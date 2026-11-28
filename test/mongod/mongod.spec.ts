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

import { equalityPins, isClauseError, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate } from '../../src/clauses/index.js';
import { bsonStandIn, isSameClause } from '../../src/testing/index.js';
import { decodeFixture, encodeFixture, standIn } from '../fixture-codec.js';
import { probeCases } from './cases.js';
import { laterProbes } from './later-cases.js';
import { moreProbes } from './more-cases.js';

type Answer = { code: ClauseErrorCode, error: string } | { ok: unknown };

interface Probe {
	arrayFilters?: readonly object[],
	grammar: 'document' | 'expression' | 'filter' | 'projection' | 'seed' | 'update',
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
	// mongod writes an expression's operator back as an object holding a list, two levels each, so 100 nested operators
	// pass its 200-level limit; the cap counts each once.
	'an expression nested 100 operators deep': ({ grammar, outcome }, next) => grammar === 'expression' && 'error' in outcome && /exceeds the limit of 200 levels/.test(outcome.error) && 'ok' in next,
	// Q1 and Q2: refused at parse though mongod takes them.
	'decided refusals (Q1–Q2)': ({ outcome }, next) => 'ok' in outcome && 'code' in next && DECIDED.includes(next.code),
	// mongod refuses these for what the query or the stage around them lacks, which a parse of the clause can't see.
	'needs a context the clause has no part in': ({ input, outcome }, next) => 'error' in outcome && 'ok' in next
		&& /requires text score metadata|\$geoNear (distance|point) metadata|sortKey|SEARCH_META|Failed to produce a solution for TEXT under OR|error processing query/.test(outcome.error) && !!input,
	// Every grammar stops at 100 levels, the limit MongoDB documents; mongod itself goes to 180 or 200.
	'past the nesting cap of 100 levels': ({ outcome }, next) => 'ok' in outcome && 'code' in next && next.code === 'NestingDepth'
};

function answer(probe: Probe): Answer {
	try {
		switch (probe.grammar) {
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
		}

		return { ok: true };
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return { code: error.code, error: error.message };
	}
}

function isSame(probe: Probe, next: Answer): boolean {
	if ('ok' in probe.outcome !== 'ok' in next) return false;
	if (probe.grammar !== 'seed' || !('ok' in next) || !('ok' in probe.outcome)) return true;

	return isSameClause(next.ok, probe.outcome.ok, { prototypes: false });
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

/** A probe's input as the case spelled it: the driver appends an `_id` to a document it inserts, and so to the record. */
function sent({ grammar, input }: Probe): unknown {
	if (grammar !== 'document' || input === null || typeof input !== 'object' || Object.keys(input).at(-1) !== '_id') return input;

	const { _id, ...rest } = input as Record<string, unknown>;

	return (_id as { _bsontype?: string })._bsontype === 'ObjectId' ? rest : input;
}

/** `value` as the fixture spells it, key order included, with an ObjectId's random hex left out. */
function spelled(value: unknown): string {
	return encodeFixture(value).replace(/("bsontype": "ObjectId",\s*"\\u0000type": "bson",\s*"value": )"[0-9a-f]*"/g, '$1""');
}

describe(`mongod ${version}: the probes`, () => {
	it('sends each probe as recorded, key order included', () => {
		const probes = [...probeCases(standInBson), ...moreProbes(standInBson), ...laterProbes(standInBson)];
		const changed = probes.flatMap((probe, at) => {
			const recorded = cases[at];

			return recorded?.name === probe.name && spelled(sent(recorded)) === spelled(probe.raw) ? [] : [`${probe.grammar}: ${probe.name}`];
		});

		assert.equal(probes.length, cases.length);
		assert.deepEqual(changed, []);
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
