/**
 * Each probe of cases.ts, more-cases.ts, later-cases.ts and value-key-cases.ts is sent to a mongod started for the
 * run (see mongod.ts), and read as mongod reads it: accepted or refused alike, an upsert seeding the same row, a
 * pipeline leaving the same row.
 * Every other probe falls under a named difference, and a named difference no probe falls under fails, so none
 * outlives its cause. Without a mongod (MONGOD_BIN and MONGODB_DRIVER), the spec is skipped, except under
 * `npm run test:mongod`, which requires one.
 */
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import type { ClauseErrorCode } from '../../src/clauses/errors.js';
import type { FilterParseOptions } from '../../src/clauses/index.js';
import type { AskedProbe, MongodAnswer } from './ask.js';

import { equalityPins, isClauseError, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, writes } from '../../src/clauses/index.js';
import { isSameClause } from '../../src/testing/index.js';
import { askAll, asSent } from './ask.js';
import { startMongod } from './mongod.js';

type Answer = { code: ClauseErrorCode, error: string } | { ok: unknown };

type Probe = AskedProbe & { outcome: MongodAnswer };

const MISSING = ['MONGOD_BIN', 'MONGODB_DRIVER'].filter(name => !process.env[name]);
const SKIP = MISSING.length > 0 ? `needs a mongod: set ${MISSING.join(' and ')} (see test/mongod/mongod.ts)` : false;

if (SKIP && process.env['npm_lifecycle_event'] === 'test:mongod') throw new Error(`npm run test:mongod ${SKIP}`);

/** The refusals decided for the parse, beyond mongod's, of unsafe, `$`-prefixed and positional segments and keys. */
const DECIDED: readonly ClauseErrorCode[] = ['OperatorSegment', 'PositionalInFilter', 'UnsafeKey'];

/** The words of a decided refusal of a key a value holds: a geospatial operand's, or a row's own field. */
const geoKey = /^The value at '[^']*' names '|is not valid in a value$/;
const documentField = /^A document may not name a field '|^The dollar \(\$\) prefixed field '[^.']+' in '[^.']+' is not valid for storage$/;

let cases: Probe[] = [];
let version = '';

/** A difference from what mongod answered, by name: whether it explains one probe. */
const differences: Readonly<Record<string, (probe: Probe, next: Answer) => boolean>> = {
	// $fill is refused in an update though mongod takes it: no update documents it.
	'$fill kept out of updates': ({ input }, next) => JSON.stringify(input).includes('$fill') && 'code' in next && next.code === 'PipelineStage',
	// ask.ts sends an expression as a $project field, where mongod reads an object as a projection: a DBRef
	// there is taken, and in any expression refused, as the parse refuses it.
	'a DBRef $project reads as a projection': ({ grammar, outcome }, next) => grammar === 'expression' && 'ok' in outcome && 'code' in next && /^An object representing an expression must have exactly one field/.test(next.error),
	// mongod reads {} as a replacement, the row replaced with an empty one: no update of operators.
	'an empty update is a replacement': ({ grammar, input, outcome }, next) => grammar === 'update' && isPlainEmpty(input) && 'ok' in outcome && 'code' in next && next.code === 'InvalidClause',
	// A pattern ($regex's, $jsonSchema's patternProperties') is mongod's (PCRE2's) to judge: the parse takes any string.
	'a pattern mongod judges': ({ outcome }, next) => 'error' in outcome && /^(Regular expression is invalid|Invalid regular expression)/.test(outcome.error) && 'ok' in next,
	// A pipeline's upserted row depth is left to mongod: a later stage or arm may drop what an earlier one built.
	'a pipeline\'s upserted row depth is left to mongod': ({ grammar, input, outcome }, next) => grammar === 'upsert' && Array.isArray(input) && 'error' in outcome && /^(Plan executor error during update :: caused by :: )?Document exceeds maximum nesting depth/.test(outcome.error) && 'ok' in next,
	// Refused at parse though mongod takes them. A key inside any other value is data, as mongod reads it: no
	// difference explains its refusal.
	'decided refusals: a geospatial operand naming an unsafe or $-prefixed key': ({ outcome }, next) => 'ok' in outcome && 'code' in next && geoKey.test(next.error),
	'decided refusals: an unsafe or $-prefixed field of a document, or of a row a pipeline constant replaces': ({ grammar, outcome }, next) => grammar !== 'filter' && 'ok' in outcome && 'code' in next && documentField.test(next.error),
	'decided refusals: mixed operator objects': ({ outcome }, next) => 'ok' in outcome && 'code' in next && next.code === 'MixedOperators',
	'decided refusals: unsafe, $-prefixed and positional segments and field names': ({ outcome }, next) => 'ok' in outcome && 'code' in next && DECIDED.includes(next.code) && !geoKey.test(next.error) && !/not valid (in a value|for storage)|^A document may not name/.test(next.error),
	// mongod refuses these for what the query, the stage or the deployment around them lacks, which a parse of the clause can't see.
	'needs a context the clause has no part in': ({ input, outcome }, next) => 'error' in outcome && 'ok' in next
		&& /requires (text|\$search|\$vectorSearch) score metadata|not available in standalone mode|\$geoNear (distance|point) metadata|sortKey|SEARCH_META|Failed to produce a solution for TEXT under OR|error processing query/.test(outcome.error) && !!input
};

/**
 * What mongod takes from 8.3 on, and the parse refuses as 8.0 does (`MONGODB_VERSION`). Each explains its one probe, and
 * only from 8.3 on: an 8.0 that takes it, or a later mongod that refuses it, fails.
 */
const since83: typeof differences = {
	'8.3 on: $reduce names its variables': ({ name, outcome }, next) => name === '$reduce as' && 'ok' in outcome && 'code' in next && next.error === 'Unrecognized argument to $reduce: as',
	// 8.0 writes each operator's one argument back as a list, two levels; 8.3 doesn't.
	'8.3 on: an expression nests past 100 operators': ({ grammar, name, outcome }, next) => grammar === 'expression' && name === 'nesting 101' && 'ok' in outcome && 'code' in next && next.code === 'NestingDepth'
};

/** How `probe` is read, a filter by `filterOptions` where given. */
function answer(probe: Probe, filterOptions?: FilterParseOptions): Answer {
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
				parseFilter(probe.input, filterOptions);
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

/** The differences to expect of the mongod asked. */
function expected(): typeof differences {
	const [major = 0, minor = 0] = version.split('.').map(Number);

	return major > 8 || (major === 8 && minor >= 3) ? { ...differences, ...since83 } : differences;
}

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

function isPlainEmpty(value: unknown): boolean {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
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

	return Object.fromEntries(Object.entries(row).filter(([key]) => !removed.has(key) && (!isWhole || key === '_id')));
}

/** The row an upsert into an empty collection seeds from `filter`, built from its pins, a BSON value or `Map` as sent ({@link asSent}). */
function seededRow(filter: unknown): Record<string, unknown> {
	const row: Record<string, unknown> = {};

	for (const { path, value } of equalityPins(parseFilter(filter), 'mongoSeed')) {
		const segments = path.raw.split('.');
		let at = row;

		for (const segment of segments.slice(0, -1)) at = (at[segment] ??= {}) as Record<string, unknown>;
		at[segments.at(-1)!] = asSent(value);
	}

	delete row['_id'];

	return row;
}

describe('mongod: the probes', { skip: SKIP }, () => {
	before(async () => {
		const mongod = await startMongod();

		try {
			({ probes: cases, version } = await askAll(mongod));
		} finally {
			await mongod.stop();
		}
	});

	it('sends each probe as built, key order included', () => {
		assert.ok(cases.length > 0);
		assert.deepEqual(cases.filter(({ isUnchanged }) => !isUnchanged).map(({ grammar, name }) => `${grammar}: ${name}`), []);
	});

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

	it('reads each probe as mongod does, or by a named difference', (context) => {
		const named = expected();
		const explained: Record<string, string[]> = Object.fromEntries(Object.keys(named).map(name => [name, []]));
		const unexplained: string[] = [];

		for (const probe of cases) {
			const next = answer(probe);

			if (isSame(probe, next)) continue;

			const difference = Object.entries(named).find(([, explains]) => explains(probe, next));

			if (difference) explained[difference[0]]!.push(`${probe.grammar}: ${probe.name}`);
			else unexplained.push(`${probe.grammar}: ${probe.name}: mongod ${JSON.stringify(probe.outcome)}, parse ${JSON.stringify(next)}`);
		}

		assert.deepEqual(unexplained, [], unexplained.join('\n'));

		for (const [name, probes] of Object.entries(explained)) assert.ok(probes.length > 0, `the difference '${name}' explains no probe`);

		const counts = Object.entries(explained).map(([name, probes]) => `${name} ${probes.length}`).join(', ');

		context.diagnostic(`mongod ${version}: ${cases.length} probes, ${cases.filter(({ outcome }) => 'error' in outcome).length} refused; differences: ${counts}`);
	});

	it('reads each filter probe as mongod does with every clause below a prefix spared from its deferral, or by a named difference', (context) => {
		let spares = 0;
		const spared: FilterParseOptions = { defer: { match: () => true, spare: () => (spares++, true) } };
		const unexplained: string[] = [];
		let compared = 0;
		let asked = 0;

		for (const probe of cases) {
			if (probe.grammar !== 'filter') continue;

			const before = spares;
			const next = answer(probe, spared);

			compared++;
			if (spares > before) asked++;
			if (isSame(probe, next) || Object.values(differences).some(explains => explains(probe, next))) continue;
			unexplained.push(`${probe.name}: mongod ${JSON.stringify(probe.outcome)}, parse ${JSON.stringify(next)}`);
		}

		assert.deepEqual(unexplained, [], unexplained.join('\n'));
		assert.ok(asked >= 20, `${asked} probes reach a spare`);
		context.diagnostic(`mongod ${version}: ${compared} filter probes read spared, ${asked} reaching a spare`);
	});
});
