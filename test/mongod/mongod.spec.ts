/**
 * Each clause of cases.ts and more-cases.ts is read as mongod 8.0.17 read it (recorded by record-mongod.ts): accepted
 * or refused alike, and an upsert seeding the same row. Every other case falls under a named difference, and a named
 * difference no case falls under fails, so none outlives its cause.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import type { ClauseErrorCode } from '../../src/clauses/errors.js';
import type { Recorded } from '../fixture-codec.js';

import { equalityPins, isClauseError, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, writes } from '../../src/clauses/index.js';
import { bsonStandIn, isSameClause } from '../../src/testing/index.js';
import { decodeFixture, encodeFixture, standIn } from '../fixture-codec.js';
import { probeCases } from './cases.js';
import { laterProbes } from './later-cases.js';
import { moreProbes } from './more-cases.js';

type Answer = { code: ClauseErrorCode, error: string } | { ok: unknown };

interface Probe {
	arrayFilters?: readonly object[],
	grammar: 'applied' | 'document' | 'expression' | 'filter' | 'projection' | 'seed' | 'update' | 'upsert',
	input: unknown,
	name: string,
	outcome: Recorded
}

/** The refusals decided for the parse, beyond mongod's: mixed operator objects (Q1), unsafe and `$` keys and segments (Q2). */
const DECIDED: readonly ClauseErrorCode[] = ['MixedOperators', 'OperatorSegment', 'PositionalInFilter', 'UnsafeKey'];

const { cases, version } = decodeFixture(readFileSync(new URL('recorded.json', import.meta.url), 'utf8')) as { cases: Probe[], version: string };

/** A difference from what mongod answered, by name: whether it explains one probe. */
const differences: Readonly<Record<string, (probe: Probe, next: Answer) => boolean>> = {
	// $fill is refused in an update though mongod takes it: no update documents it.
	'$fill kept out of updates': ({ input }, next) => JSON.stringify(input).includes('$fill') && 'code' in next && next.code === 'PipelineStage',
	// The recorder sends an expression as a $project field, where mongod reads an object as a projection: a DBRef
	// there is taken, and in any expression refused, as the parse refuses it.
	'a DBRef $project reads as a projection': ({ grammar, outcome }, next) => grammar === 'expression' && 'ok' in outcome && 'code' in next && /^An object representing an expression must have exactly one field/.test(next.error),
	// A pattern ($regex's, $jsonSchema's patternProperties') is mongod's (PCRE2's) to judge: the parse takes any string.
	'a pattern mongod judges': ({ outcome }, next) => 'error' in outcome && /^(Regular expression is invalid|Invalid regular expression)/.test(outcome.error) && 'ok' in next,
	// A pipeline's upserted row depth is left to mongod: a later stage or arm may drop what an earlier one built.
	'a pipeline\'s upserted row depth is left to mongod': ({ grammar, input, outcome }, next) => grammar === 'upsert' && Array.isArray(input) && 'error' in outcome && /^Document exceeds maximum nesting depth/.test(outcome.error) && 'ok' in next,
	// Q1 and Q2: refused at parse though mongod takes them.
	'decided refusals (Q1–Q2)': ({ outcome }, next) => 'ok' in outcome && 'code' in next && DECIDED.includes(next.code),
	// mongod refuses these for what the query or the stage around them lacks, which a parse of the clause can't see.
	'needs a context the clause has no part in': ({ input, outcome }, next) => 'error' in outcome && 'ok' in next
		&& /requires text score metadata|\$geoNear (distance|point) metadata|sortKey|SEARCH_META|Failed to produce a solution for TEXT under OR|error processing query/.test(outcome.error) && !!input
};

function answer(probe: Probe): Answer {
	try {
		switch (probe.grammar) {
			case 'applied': return { ok: rowAfter(probe.input) };
			case 'document':
				parseDocument(probe.input);
				break;
			case 'expression':
				parseExpression(probe.input);
				break;
			case 'filter':
				parseFilter(probe.input);
				break;
			case 'projection':
				parseProjection(probe.input);
				break;
			case 'seed': return { ok: seededRow(probe.input) };
			case 'update':
				parseUpdate(probe.input, { arrayFilters: probe.arrayFilters });
				break;
			case 'upsert':
				parseUpdate(probe.input, { upsert: true });
				break;
		}

		return { ok: true };
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return { code: error.code, error: error.message };
	}
}

function isSame(probe: Probe, next: Answer): boolean {
	if ('ok' in probe.outcome !== 'ok' in next) return false;
	if ((probe.grammar !== 'seed' && probe.grammar !== 'applied') || !('ok' in next) || !('ok' in probe.outcome)) return true;

	return isSameClause(next.ok, probe.outcome.ok, { prototypes: false });
}

/**
 * The fields of `{ _id: 1, a: 1, b: 2 }` a pipeline of one `$project` keeps, as its `writes()` say: an inclusion
 * (a write of the whole row) keeps `_id` unless it removes it; an exclusion keeps every field it doesn't remove. A
 * `$meta` field holds nothing outside a text search, so the row holds only what is kept.
 */
function rowAfter(pipeline: unknown): Record<string, unknown> {
	const written = writes(parseUpdate(pipeline));
	const removed = new Set(written.filter(({ kind }) => kind === 'removes').map(({ path }) => path.raw));
	const isWhole = written.some(({ kind, path }) => kind === 'stores' && path.raw === '');
	const row: Record<string, unknown> = { _id: 1, a: 1, b: 2 };

	// An update keeps the row's _id whatever its $project says.
	return Object.fromEntries(Object.entries(row).filter(([key]) => key === '_id' || (!removed.has(key) && !isWhole)));
}

/** The row an upsert into an empty collection seeds from `filter`, built from its pins. */
function seededRow(filter: unknown): Record<string, unknown> {
	const row: Record<string, unknown> = {};

	for (const { path, value } of equalityPins(parseFilter(filter), 'mongoSeed')) {
		const segments = path.raw.split('.');
		let at = row;

		for (const segment of segments.slice(0, -1)) at = (at[segment] ??= {}) as Record<string, unknown>;
		at[segments.at(-1)!] = value;
	}

	delete row['_id'];

	return row;
}

/** The driver's `bson` as cases.ts uses it, building stand-ins spelled as the recorder spells the real classes. */
const standInBson = {
	Binary: class {
		constructor(buffer: Buffer) {
			return bsonStandIn('Binary', buffer.toString('base64'));
		}
	},
	BSONRegExp: class {
		constructor(pattern: string, options: string) {
			return standIn('BSONRegExp', JSON.stringify([pattern, options]));
		}
	},
	Decimal128: { fromString: (text: string) => bsonStandIn('Decimal128', text) },
	Double: class {
		constructor(value: number) {
			return bsonStandIn('Double', String(value));
		}
	},
	Int32: class {
		constructor(value: number) {
			return bsonStandIn('Int32', String(value));
		}
	},
	Long: { fromNumber: (value: number) => bsonStandIn('Long', String(value)), fromString: (text: string) => bsonStandIn('Long', text) },
	ObjectId: class {
		constructor() {
			return bsonStandIn('ObjectId', '');
		}
	}
};

/** `value` as the fixture spells it, key order included, with an ObjectId's random hex left out. */
function spelled(value: unknown): string {
	return encodeFixture(value).replace(/("bsontype": "ObjectId",\s*"\\u0000type": "bson",\s*"value": )"[0-9a-f]*"/g, '$1""');
}

describe(`mongod ${version}: the probes`, () => {
	it('sends each probe as recorded, key order included', () => {
		const probes = [...probeCases(standInBson), ...moreProbes(standInBson), ...laterProbes(standInBson)];
		const changed = probes.flatMap((probe, at) => {
			const recorded = cases[at];

			return recorded?.name === probe.name && spelled(recorded.input) === spelled(probe.raw) ? [] : [`${probe.grammar}: ${probe.name}`];
		});

		assert.equal(probes.length, cases.length);
		assert.deepEqual(changed, []);
	});
});

/** The strings `value` holds as values (not keys, operators or references), of four characters or more. */
function heldStrings(value: unknown, found: string[] = []): string[] {
	if (typeof value === 'string') {
		if (value.length >= 4 && !value.startsWith('$')) found.push(value);
	} else if (Array.isArray(value)) {
		for (const item of value) heldStrings(item, found);
	} else if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
		for (const item of Object.values(value)) heldStrings(item, found);
	}

	return found;
}

describe(`mongod ${version}: the words of a refusal`, () => {
	it('print a value the clause holds only where mongod\'s words print it too', () => {
		const printed: string[] = [];

		for (const probe of cases) {
			if (!('error' in probe.outcome)) continue;

			const next = answer(probe);

			if (!('code' in next)) continue;
			for (const held of heldStrings(probe.input)) {
				// mongod cuts a long value short; its start is enough to tell it printed it.
				if (next.error.includes(held) && !probe.outcome.error.includes(held.slice(0, 40))) printed.push(`${probe.grammar}: ${probe.name}: '${held}' in ${next.error}`);
			}
		}

		assert.deepEqual(printed, []);
	});
});

describe(`mongod ${version}: what the parsers accept and refuse`, () => {
	it('reads each probe as mongod does, or by a named difference', () => {
		const explained: Record<string, string[]> = Object.fromEntries(Object.keys(differences).map(name => [name, []]));
		const unexplained: string[] = [];

		for (const probe of cases) {
			const next = answer(probe);

			if (isSame(probe, next)) continue;

			const difference = Object.entries(differences).find(([, explains]) => explains(probe, next));

			if (difference) explained[difference[0]]!.push(`${probe.grammar}: ${probe.name}`);
			else unexplained.push(`${probe.grammar}: ${probe.name}: mongod ${JSON.stringify(probe.outcome)}, parse ${JSON.stringify(next)}`);
		}

		assert.deepEqual(unexplained, [], unexplained.join('\n'));

		for (const [name, probes] of Object.entries(explained)) assert.ok(probes.length > 0, `the difference '${name}' explains no probe`);
	});
});
