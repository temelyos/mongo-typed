/**
 * `ignoreUndefined` against the driver's own: an update read with it and written back, sent as the driver sends any
 * statement, stores what the statement as given stores sent with the driver's `ignoreUndefined: true`, row for row, or
 * is refused where that is. `undefined` is drawn outside conditions only: the driver leaves a key out of a `$pull`'s
 * condition too, where the parse keeps it. Skipped without a mongod, except under `npm run test:mongod`.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import type { Mongod } from './mongod.js';

import { isClauseError, parseUpdate, serialize } from '../../src/clauses/index.js';
import { arbUpdate } from '../../src/testing/index.js';
import { startMongod } from './mongod.js';

const MISSING = ['MONGOD_BIN', 'MONGODB_DRIVER'].filter(name => !process.env[name]);
const SKIP = MISSING.length > 0 ? `needs a mongod: set ${MISSING.join(' and ')} (see test/mongod/mongod.ts)` : false;

if (SKIP && process.env['npm_lifecycle_event'] === 'test:mongod') throw new Error(`npm run test:mongod ${SKIP}`);

const SEED = 20_261_130;

const key = fc.constantFrom('a', 'b', 'k');

/** Values a row holds and a statement writes, `undefined` among them: objects and lists of a few keys. */
const values: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>(tie => ({
	value: fc.oneof(
		{ depthSize: 'small', maxDepth: 3 },
		{ arbitrary: fc.constantFrom(1, 2, 'a', null, undefined), weight: 4 },
		{ arbitrary: fc.array(tie('value'), { maxLength: 3 }), weight: 1 },
		{ arbitrary: fc.dictionary(key, tie('value'), { maxKeys: 3 }), weight: 2 }
	)
})).value;

function holdsMap(value: unknown): boolean {
	if (value instanceof Map) return true;
	if (Array.isArray(value)) return value.some(holdsMap);

	return isPlain(value) && Object.values(value).some(holdsMap);
}

function holdsUndefined(value: unknown): boolean {
	if (value === undefined) return true;
	if (Array.isArray(value)) return value.some(holdsUndefined);
	if (value instanceof Map) return [...value.values()].some(holdsUndefined);

	return isPlain(value) && Object.values(value).some(holdsUndefined);
}

/** Whether `seed` picks `text`, one time in `times`: by a hash that mixes every bit, as a few draws ask of one seed. */
function isOneIn(times: number, text: string, seed: number): boolean {
	let hash = Math.imul(seed, 2_654_435_761);

	for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16_777_619);

	return ((hash ^ (hash >>> 15)) >>> 0) % times === 0;
}

function isPicked(text: string, seed: number): boolean {
	let hash = seed;

	for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;

	return (hash & 1) === 1;
}

function isPlain(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** What `run` refuses with, by mongod's code or the driver's own name; `undefined` where it is taken. */
async function refusalOf(run: () => Promise<unknown>): Promise<number | string | undefined> {
	return await run().then(() => undefined, (error: { code?: number, name?: string }) => error.code ?? error.name ?? 'error');
}

/**
 * `update` with `undefined` where `seed` picks, outside a condition: a clause, an entry, a key below one (some in a
 * `Map`, which the driver writes as a document), `$each` itself, and a `$bit` or `$currentDate` operand's key.
 */
function withUndefined(update: Record<string, unknown>, seed: number): Record<string, unknown> {
	const add = (value: unknown, at: string): unknown => {
		if (Array.isArray(value)) return value.map((item, index) => add(item, `${at}.${index}`));
		if (!isPlain(value)) return value;

		const entries: [string, unknown][] = Object.entries(value).map(([field, item]) => [field, add(item, `${at}.${field}`)]);

		if (isPicked(at, seed)) entries.splice(Math.abs(seed) % (entries.length + 1), 0, ['u', undefined]);

		return isPicked(`${at}#map`, seed) ? new Map(entries) : Object.fromEntries(entries);
	};
	const stored = new Set(['$addToSet', '$max', '$min', '$push', '$set', '$setOnInsert']);
	const clauses: [string, unknown][] = Object.entries(update).map(([op, clause]) => {
		if (!isPlain(clause) || op === '$pull' || op === '$pullAll') return [op, clause];

		const entries: [string, unknown][] = Object.entries(clause).map(([path, value]) => {
			if ((op === '$push' || op === '$addToSet') && isPlain(value) && '$each' in value && isPicked(`${path}#each`, seed)) return [path, { ...value, $each: undefined }];

			return [path, stored.has(op) ? add(value, path) : value];
		});

		if (isPicked(op, seed)) entries.push(['zu', undefined]);

		return [op, Object.fromEntries(entries)];
	});
	const named = new Set(clauses.map(([op]) => op));

	// Clauses beside: one holding undefined, and operands of $bit and $currentDate holding it.
	if (isOneIn(3, '#clause', seed)) clauses.push([named.has('$min') ? '$max' : '$min', undefined]);
	if (!named.has('$bit') && isOneIn(8, '#bit', seed)) clauses.push(['$bit', { zbit: isOneIn(2, '#bit2', seed) ? { and: undefined } : { and: 1, or: undefined } }]);
	if (!named.has('$currentDate') && isOneIn(8, '#date', seed)) clauses.push(['$currentDate', { zdate: { $type: undefined } }]);

	return Object.fromEntries(clauses);
}

describe('mongod: ignoreUndefined', { skip: SKIP }, () => {
	let mongod: Mongod;

	before(async () => {
		mongod = await startMongod();
	});

	after(async () => {
		await mongod.stop();
	});

	it('stores what the driver\'s own ignoreUndefined stores, row for row, and is refused where that is', async (context) => {
		const read = mongod.db.collection('read');
		const driver = mongod.db.collection('driver');
		const rows = await fc.sample(fc.dictionary(fc.constantFrom('a', 'b', 'lines', 'name', 'qty', 'tags'), values, { maxKeys: 4 }), { numRuns: 40, seed: SEED });
		const statements = await fc.sample(fc.tuple(arbUpdate({ values }), fc.integer(), fc.boolean()), { numRuns: 1200, seed: SEED });
		const counts = { compared: 0, maps: 0, refused: 0, refusedByParse: 0, upserted: 0, withUndefined: 0 };

		for (const [index, [{ arrayFilters, update }, seed, isUpsert]] of statements.entries()) {
			if (Array.isArray(update)) continue;

			const given = withUndefined(update as Record<string, unknown>, seed);
			const row = rows[index % rows.length]!;
			const _id = isUpsert ? `missing${index}` : 'row';
			const options = { ...(arrayFilters && { arrayFilters }), upsert: isUpsert };

			await read.deleteMany({});
			await driver.deleteMany({});
			if (!isUpsert) {
				await read.insertOne({ ...row, _id });
				await driver.insertOne({ ...row, _id });
			}

			const theirs = await refusalOf(() => driver.updateOne({ _id }, given, { ...options, ignoreUndefined: true }));
			let sent: unknown;

			try {
				sent = serialize(parseUpdate(given, { arrayFilters, ignoreUndefined: true, upsert: isUpsert }));
			} catch (error) {
				if (!isClauseError(error)) throw error;
				// What the parse refuses, the driver or mongod refuses too.
				assert.notEqual(theirs, undefined, `${JSON.stringify(given)} refused by the parse (${error.code}), taken by mongod`);
				counts.refusedByParse++;
				continue;
			}

			const ours = await refusalOf(() => read.updateOne({ _id }, sent, options));

			assert.equal(ours, theirs, `${JSON.stringify(given)} refused alike, sent as ${JSON.stringify(sent)}`);
			if (ours !== undefined) {
				counts.refused++;
				continue;
			}

			// A time stamped as each runs is no value two writes agree on: the rows are compared without it.
			const stamped = Object.keys(isPlain(given['$currentDate']) ? given['$currentDate'] : {}).map(path => path.split('.')[0]);
			const without = (found: unknown) => Object.fromEntries(Object.entries(found as Record<string, unknown>).filter(([key]) => !stamped.includes(key)));

			assert.deepStrictEqual(without(await read.findOne({ _id })), without(await driver.findOne({ _id })), `${JSON.stringify(given)} sent as ${JSON.stringify(sent)}`);
			counts.compared++;
			if (isUpsert) counts.upserted++;
			if (holdsUndefined(given)) counts.withUndefined++;
			if (holdsMap(given)) counts.maps++;
		}

		context.diagnostic(JSON.stringify(counts));
		assert.ok(counts.maps > 30, JSON.stringify(counts));
		assert.ok(counts.refusedByParse > 30, JSON.stringify(counts));
		assert.ok(counts.compared > 400, JSON.stringify(counts));
		assert.ok(counts.withUndefined > 250, JSON.stringify(counts));
		assert.ok(counts.upserted > 100, JSON.stringify(counts));
	});
});
