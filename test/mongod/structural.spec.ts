/**
 * What the structural transforms mean, asked of a mongod started for the run (see mongod.ts): a filter split in two
 * matches, as `{ $and: [matched, rest] }`, the rows the filter matched; clauses replaced (filters ANDed in, clauses, or
 * nothing) match what the object without them, ANDed with what replaced them, matches, and are refused where that is;
 * a merged projection shows what either shows, a narrowed one what both show. Skipped without a mongod, except under
 * `npm run test:mongod`.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type { FieldPath, ProjectionTree } from '../../src/clauses/index.js';
import type { Mongod } from './mongod.js';

import { deferredParts, isClauseError, mapPaths, mergeProjections, narrowProjection, parseFilter, parseProjection, serialize, split } from '../../src/clauses/index.js';
import { arbDocument, arbFilter } from '../../src/testing/index.js';
import { arbAndCase, built, changed, isRefusedCase, PLACES } from '../and-in-place-cases.js';
import { startMongod } from './mongod.js';

const MISSING = ['MONGOD_BIN', 'MONGODB_DRIVER'].filter(name => !process.env[name]);
const SKIP = MISSING.length > 0 ? `needs a mongod: set ${MISSING.join(' and ')} (see test/mongod/mongod.ts)` : false;

if (SKIP && process.env['npm_lifecycle_event'] === 'test:mongod') throw new Error(`npm run test:mongod ${SKIP}`);

const SEED = 20_261_128;

/** Values few enough that filters and rows meet. */
const values = fc.oneof(fc.constantFrom(1, 2, 'a', 'b', null, true), fc.array(fc.constantFrom(1, 2, 'a'), { maxLength: 3 }), fc.constant({ name: 'a', qty: 1 }));

/** The ids `filter` matches, sorted, or `undefined` where mongod refuses it. */
async function idsOf(collection: any, filter: unknown): Promise<number[] | undefined> {
	try {
		const rows = await collection.find(filter, { projection: { _id: 1 } }).toArray();

		return rows.map(({ _id }: { _id: number }) => _id).sort((a: number, b: number) => a - b);
	} catch {
		return undefined;
	}
}

function isPicked(text: string, seed: number): boolean {
	let hash = seed;

	for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;

	return (hash & 1) === 1;
}

/** `value` without what holds nothing: an empty object, or a list of only such, which a projection may leave or not. */
function normal(value: unknown): unknown {
	if (Array.isArray(value)) {
		const items = value.map(normal);

		return items.every(item => item === EMPTY) ? EMPTY : items;
	}
	if (value === null || typeof value !== 'object' || value instanceof Date) return value;

	const entries = Object.entries(value).map(([key, item]) => [key, normal(item)] as const).filter(([, item]) => item !== EMPTY);

	return entries.length === 0 ? EMPTY : Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
}

const EMPTY = Symbol('empty');

/** What two projected rows both show. */
function intersection(a: unknown, b: unknown): unknown {
	if (a === undefined || b === undefined) return undefined;
	if (Array.isArray(a) && Array.isArray(b)) return Array.from({ length: Math.min(a.length, b.length) }, (_, index) => intersection(a[index], b[index]));
	if (isObject(a) && isObject(b)) return Object.fromEntries(Object.keys(a).filter(key => key in b).map(key => [key, intersection(a[key], b[key])]).filter(([, item]) => item !== undefined));

	return a;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/** What two projected rows show together: fields of either, merged below; lists item by item. */
function union(a: unknown, b: unknown): unknown {
	if (a === undefined) return b;
	if (b === undefined) return a;
	if (Array.isArray(a) && Array.isArray(b)) return Array.from({ length: Math.max(a.length, b.length) }, (_, index) => union(a[index], b[index]));
	if (isObject(a) && isObject(b)) return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map(key => [key, union(a[key], b[key])]));

	return a;
}

/** Rows of objects and lists of objects, so a projection's lists line up item by item. */
const row = fc.record({
	a: fc.oneof(fc.record({ x: fc.integer({ max: 3, min: 0 }), y: fc.constantFrom('p', 'q') }, { requiredKeys: [] }), fc.constant(5)),
	b: fc.integer({ max: 3, min: 0 }),
	c: fc.record({ d: fc.record({ e: fc.integer({ max: 3, min: 0 }), f: fc.boolean() }, { requiredKeys: [] }) }, { requiredKeys: [] }),
	lines: fc.array(fc.record({ qty: fc.integer({ max: 3, min: 0 }), sku: fc.constantFrom('s', 't') }, { requiredKeys: [] }), { maxLength: 3 })
}, { requiredKeys: [] });

/** A projection of flags: keeping or removing a few of the rows' paths, `_id` shown or hidden or left to its default. */
const projection = fc.tuple(
	fc.uniqueArray(fc.constantFrom('a', 'a.x', 'a.y', 'b', 'c', 'c.d', 'c.d.e', 'lines', 'lines.qty', 'lines.sku'), { maxLength: 3, minLength: 1 }),
	fc.constantFrom(0, 1),
	fc.constantFrom(undefined, 0, 1)
).map(([paths, flag, id]) => ({ ...(id !== undefined && { _id: id }), ...Object.fromEntries(paths.map(path => [path, flag])) }));

describe('mongod: the structural transforms', { skip: SKIP }, () => {
	let mongod: Mongod;
	let filterRows: any;
	let projectionRows: any;

	before(async () => {
		mongod = await startMongod();
		filterRows = mongod.db.collection('filter_rows');
		projectionRows = mongod.db.collection('projection_rows');

		const documents = await fc.sample(arbDocument({ values }), { numRuns: 60, seed: SEED });

		await filterRows.insertMany(documents.map((document, index) => ({ ...document, _id: index })));
		await filterRows.createIndex({ loc: '2dsphere' });
		await filterRows.createIndex({ name: 'text' });
		await projectionRows.insertMany((await fc.sample(row, { numRuns: 40, seed: SEED })).map((document, index) => ({ ...document, _id: index })));
	});

	after(async () => {
		await mongod.stop();
	});

	it('split: matched and rest together match the rows the filter matched', async () => {
		const filters = await fc.sample(fc.tuple(arbFilter({ values }), fc.integer()), { numRuns: 400, seed: SEED });
		let compared = 0;
		let moved = 0;

		for (const [raw, seed] of filters) {
			// $sampleRate draws rows at random: no two finds agree.
			if (JSON.stringify(raw).includes('$sampleRate')) continue;

			let parts;

			try {
				parts = split(parseFilter(raw), clause => isPicked(JSON.stringify(clause), seed));
			} catch (error) {
				if (isClauseError(error)) continue;
				throw error;
			}

			const expected = await idsOf(filterRows, raw);

			if (!expected) continue;

			const got = await idsOf(filterRows, { $and: [serialize(parts.matched), serialize(parts.rest)] });

			assert.deepEqual(got, expected, `${JSON.stringify(raw)} split into ${JSON.stringify(serialize(parts.matched))} and ${JSON.stringify(serialize(parts.rest))}`);
			compared++;
			if (parts.matched.clauses.length > 0) moved++;
		}

		assert.ok(compared > 200, `${compared} filters compared`);
		assert.ok(moved > 100, `${moved} with a clause moved`);
	});

	it('replaceClauses: { and }, lists, clauses and null in every place a filter object sits, objects left empty too, match what { $and: [object, ...filters, clauses] } there matches, refused exactly where that or the emptied-arm rule is', async (context) => {
		const rows = mongod.db.collection('and_rows');
		const fields = fc.record({ code: values, name: values, qty: values, zKept: fc.constantFrom(1, 2), zM0r0: values, zM0r1: values, zM1r0: values, zM2r0: values }, { requiredKeys: [] });

		await rows.insertMany((await fc.sample(fc.tuple(arbDocument({ values }), fields, fc.array(fields, { maxLength: 3 })), { numRuns: 80, seed: SEED }))
			.map(([document, own, lines], index) => ({ ...document, ...own, _id: index, lines })));

		const counts: Record<string, number> = {};
		let refused = 0;
		// Refused by the emptied-arm rule: a $nor arm left empty, or beside a {}.
		let guarded = 0;
		// Rows some but not all of which match: a comparison that tells filters apart.
		let telling = 0;

		for (const drawn of await fc.sample(arbAndCase({ values }, true), { numRuns: 1000, seed: SEED })) {
			const each = built(drawn);

			// $sampleRate draws rows at random: no two finds agree.
			if (JSON.stringify([each.given, each.expected]).includes('$sampleRate')) continue;

			const result = changed(each);
			// Refused where the $and of them is, and where the emptied-arm rule refuses a $nor: one that would match no row.
			const isExpected = !isRefusedCase(each);

			assert.equal(result !== undefined, isExpected, `refused where the $and of them is, or the emptied-arm rule: ${JSON.stringify(each.given)}`);
			if (!result) {
				refused++;
				if (each.guard === 'refuses') guarded++;
				continue;
			}

			// Where the rule drops the $or, which matched every row, the filter matches every row.
			const expected = await idsOf(rows, each.guard === 'drops' ? {} : each.expected);

			assert.deepEqual(await idsOf(rows, result), expected, `${JSON.stringify(each.given)} changed to ${JSON.stringify(result)}, for ${JSON.stringify(each.expected)}`);
			if (expected) counts[drawn.place.name] = (counts[drawn.place.name] ?? 0) + 1;
			if (expected && expected.length > 0 && expected.length < 80) telling++;
		}

		context.diagnostic(`${JSON.stringify(counts)} compared, ${telling} matching some rows but not all, ${refused} refused (${guarded} by the emptied-arm rule)`);
		assert.ok(guarded > 20, `${guarded} refused by the emptied-arm rule`);
		assert.ok(telling > 60, `${telling} matching some rows but not all`);
		for (const place of PLACES) assert.ok((counts[place.name] ?? 0) > 30, `${counts[place.name] ?? 0} compared in ${place.name}`);
		assert.ok(refused > 20, `${refused} refused, each where the $and of them is`);
	});

	it('defer, spare and deferredParts: rest and each part, read back below its prefix, match the rows the filter matched', async (context) => {
		// Beside arbFilter's, $and nested over a few paths the rows hold, so a key repeats across arms and levels.
		const nested = (depth: number): fc.Arbitrary<Record<string, unknown>> => fc.uniqueArray(fc.oneof(
			{ arbitrary: fc.tuple(fc.constantFrom('lines.name', 'lines.qty', 'owner', 'owner.name', 'owner.qty', 'status'), fc.oneof(values, fc.constant({ $exists: true }), fc.constant({ $in: [1, 'a', null] }), fc.constant({ $ne: 2 }))), weight: 4 },
			...(depth < 3 ? [{ arbitrary: fc.tuple(fc.constantFrom('$and', '$and', '$or'), fc.array(nested(depth + 1), { maxLength: 3, minLength: 1 })), weight: 2 }] : [])
		), { maxLength: 4, selector: ([key]) => key }).map(entries => Object.fromEntries(entries) as Record<string, unknown>);
		const filters = await fc.sample(fc.tuple(fc.oneof(arbFilter({ values }), nested(0)), fc.integer()), { numRuns: 500, seed: SEED });
		const ways = [{}, { order: 'breadth' }, { merge: 'firstPlain' }, { merge: 'firstPlain', order: 'breadth' }] as const;
		// Counted for each way on its own: a way refused across the board can't hide behind the others.
		const counts = ways.map(() => ({ compared: 0, refused: 0, withParts: 0, withRepeats: 0, withSpared: 0 }));

		for (const [raw, seed] of filters) {
			if (JSON.stringify(raw).includes('$sampleRate')) continue;

			let spares = 0;
			const spare = (path: FieldPath) => {
				const picked = isPicked(path.raw, seed + 1);

				if (picked) spares++;

				return picked;
			};
			let tree;
			let rest;

			try {
				tree = parseFilter(raw, { defer: { match: path => isPicked(path.raw, seed), spare } });
				({ rest } = split(tree, clause => clause.kind === 'deferred'));
			} catch (error) {
				if (isClauseError(error)) continue;
				throw error;
			}

			const expected = await idsOf(filterRows, raw);

			if (!expected) continue;

			for (const [index, options] of ways.entries()) {
				const count = counts[index]!;
				let parts;
				let repeats = 0;

				try {
					parts = deferredParts(tree, options).map(({ prefix, raw: part }) => {
						if ('$and' in part) repeats++;

						return serialize(mapPaths(parseFilter(part), [{ from: '', to: prefix.raw }]));
					});
				} catch (error) {
					if (!isClauseError(error)) throw error;
					count.refused++;
					continue;
				}

				const got = await idsOf(filterRows, { $and: [serialize(rest), ...parts] });

				assert.deepEqual(got, expected, `${JSON.stringify(raw)} read as ${JSON.stringify(serialize(rest))} and ${JSON.stringify(parts)} (${JSON.stringify(options)})`);
				count.compared++;
				if (parts.length > 0) count.withParts++;
				if (repeats > 0) count.withRepeats++;
				if (spares > 0) count.withSpared++;
			}
		}

		for (const [index, count] of counts.entries()) {
			const way = JSON.stringify(ways[index]);

			context.diagnostic(`${way}: ${count.compared} compared, ${count.refused} refused, ${count.withParts} with a part, ${count.withRepeats} with a key repeated, ${count.withSpared} with a clause spared`);
			assert.ok(count.compared > 400, `${way}: ${count.compared} compared`);
			assert.ok(count.refused < 20, `${way}: ${count.refused} refused`);
			assert.ok(count.withParts > 90, `${way}: ${count.withParts} with a part`);
			assert.ok(count.withRepeats > 20, `${way}: ${count.withRepeats} with a key repeated`);
			assert.ok(count.withSpared > 100, `${way}: ${count.withSpared} with a clause spared`);
		}
	});

	it('merge and narrow: a field either shows, a field both show', async () => {
		const pairs = await fc.sample(fc.tuple(projection, projection), { numRuns: 400, seed: SEED });
		const found = async (raw: unknown) => (await projectionRows.find({}, { projection: raw, sort: { _id: 1 } }).toArray()) as unknown[];
		let merges = 0;
		let narrows = 0;

		for (const [rawA, rawB] of pairs) {
			let a;
			let b;

			try {
				a = parseProjection(rawA);
				b = parseProjection(rawB);
			} catch (error) {
				if (isClauseError(error)) continue;
				throw error;
			}

			const left = await found(rawA);
			const right = await found(rawB);

			for (const [transform, combine] of [[mergeProjections, union], [narrowProjection, intersection]] as const) {
				let combined: ProjectionTree;

				try {
					combined = transform(a, b);
				} catch (error) {
					if (isClauseError(error)) continue;
					throw error;
				}

				const got: unknown[] = (await found(serialize(combined))).map(normal);
				const expected = left.map((item: unknown, index: number) => normal(combine(item, right[index])));

				assert.deepEqual(got, expected, `${transform.name}(${JSON.stringify(rawA)}, ${JSON.stringify(rawB)}) = ${JSON.stringify(serialize(combined))}`);
				if (transform === mergeProjections) merges++;
				else narrows++;
			}
		}

		assert.ok(merges > 150, `${merges} merges compared`);
		assert.ok(narrows > 100, `${narrows} narrowings compared`);
	});
});
