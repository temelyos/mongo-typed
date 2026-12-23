/**
 * Reading an update's entries before each is a clause: `ignoreUndefined` (and a document's) and `flatten`. Each example
 * and edge here is plan 08's; the properties compare a parse with each option against a parse of the statement shaped
 * by hand.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import type { UpdateCase } from '../../testing/index.js';
import type { ClauseErrorCode, FieldPath, UpdateTree } from '../index.js';

import { arbUpdate, arbValue, bsonStandIn, cloneClause, isSameClause } from '../../testing/index.js';
import { modelClauses } from '../../zod/index.js';
import { isClauseError, mapValues, moveEntry, parseDocument, parseUpdate, pathMatcher, serialize, setEntry } from '../index.js';

const NUM_RUNS = 300;

interface HandFlattened {
	refusal?: { code: ClauseErrorCode, path?: string, readBefore: Record<string, unknown> },
	statement?: Record<string, unknown>
}

/** The ClauseError `run` throws, its code; `undefined` where it doesn't throw. */
function codeOf(run: () => unknown): ClauseErrorCode | undefined {
	try {
		run();

		return undefined;
	} catch (error) {
		if (!isClauseError(error)) throw error;

		return error.code;
	}
}

/** `value` without a key holding `undefined`, at any depth, a `Map`'s too; a list keeps its elements. By hand. */
function definedByHand(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(item => (item === undefined ? item : definedByHand(item)));
	if (value instanceof Map) return new Map([...value].filter(([, item]) => item !== undefined).map(([key, item]) => [key, definedByHand(item)]));
	if (!isPlain(value)) return value;

	return objectOf(value, Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, definedByHand(item)]));
}

/**
 * `update` as `flatten` reads it with `test`, by hand: the statement, or where it is refused, what is refused (a key
 * no path can name, digits but a record's, at the object's path; a path written twice) and the statement read up to it.
 */
function flattenedByHand(update: Record<string, unknown>, test: (path: string, op: string) => boolean): HandFlattened {
	const read: [string, unknown][] = [];

	for (const [op, clause] of Object.entries(update)) {
		if (!isPlain(clause) || (op !== '$set' && op !== '$setOnInsert')) {
			read.push([op, clause]);
			continue;
		}

		const entries: [string, unknown][] = [];
		const flat = (key: string, value: unknown): string | undefined => {
			if (!isPlain(value) || !test(key, op)) {
				entries.push([key, value]);
				return undefined;
			}

			for (const [field, item] of Object.entries(value)) {
				if (field === '' || field.startsWith('$') || field.includes('.') || /^\d+$/.test(field) || ['__proto__', 'constructor', 'prototype'].includes(field)) return key;

				const refused = flat(`${key}.${field}`, item);

				if (refused !== undefined) return refused;
			}

			return undefined;
		};

		for (const [key, value] of Object.entries(clause)) {
			const refused = flat(key, value);

			if (refused !== undefined) return { refusal: { code: 'TransformRefused', path: refused, readBefore: objectOf(update, [...read, [op, objectOf(clause, entries)]]) } };
		}

		read.push([op, objectOf(clause, entries)]);
		// One path written twice no object can hold: a conflict, once every entry is read.
		if (new Set(entries.map(([key]) => key)).size < entries.length) return { refusal: { code: 'PathConflict', readBefore: objectOf(update, read) } };
	}

	return { statement: objectOf(update, read) };
}

function holdsUndefined(value: unknown): boolean {
	if (value === undefined) return true;
	if (Array.isArray(value)) return value.some(holdsUndefined);
	if (value instanceof Map) return [...value.values()].some(holdsUndefined);

	return isPlain(value) && Object.values(value).some(holdsUndefined);
}

/** `update` as `ignoreUndefined` reads it, by hand: a clause and entry holding `undefined` left out, and each key below one, but in `$pull` and `$pullAll`. */
function ignoredByHand(update: Record<string, unknown>): Record<string, unknown> {
	return objectOf(update, Object.entries(update).filter(([, clause]) => clause !== undefined).map(([op, clause]) => {
		if (!isPlain(clause)) return [op, clause];

		const entries = Object.entries(clause).filter(([, value]) => value !== undefined);

		return [op, objectOf(clause, op === '$pull' || op === '$pullAll' ? entries : entries.map(([key, value]) => [key, definedByHand(value)]))];
	}));
}

function isPicked(text: string, seed: number): boolean {
	let hash = seed;

	for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;

	return (hash & 1) === 1;
}

function isPlain(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;

	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

/** An object of `entries`, of `like`'s prototype, `__proto__` kept as a key. */
function objectOf(like: object, entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
	const result = Object.create(Object.getPrototypeOf(like) as null | object) as Record<string, unknown>;

	for (const [key, value] of entries) Object.defineProperty(result, key, { configurable: true, enumerable: true, value, writable: true });

	return result;
}

/** What `run` gives, serialised, or the code and path it is refused with. */
function outcome(run: () => UpdateTree): { code?: ClauseErrorCode, path?: string, written?: unknown } {
	try {
		return { written: serialize(run()) };
	} catch (error) {
		if (!isClauseError(error)) throw error;

		return { code: error.code, path: error.path };
	}
}

/** `update`, given `undefined` at keys `seed` picks outside a condition: a clause's, an entry's, and below what an entry holds. */
function withUndefined(update: Record<string, unknown>, seed: number): Record<string, unknown> {
	let added = 0;
	const add = (value: unknown, at: string, isCondition: boolean): unknown => {
		if (Array.isArray(value)) return value.map((item, index) => add(item, `${at}.${index}`, isCondition));
		if (!isPlain(value) || isCondition) return value;

		const entries: [string, unknown][] = Object.entries(value).map(([key, item]) => [key, add(item, `${at}.${key}`, isCondition)]);

		if (isPicked(at, seed)) entries.splice(Math.abs(seed + at.length) % (entries.length + 1), 0, [`u${added++}`, undefined]);

		// Some a Map, which the driver writes as a document, leaving out its keys holding undefined alike.
		return isPicked(`${at}#map`, seed) && isPicked(`${at}#map2`, seed) ? new Map(entries) : objectOf(value, entries);
	};
	const entries: [string, unknown][] = Object.entries(update).map(([op, clause]) => {
		if (!isPlain(clause)) return [op, clause];

		const held: [string, unknown][] = Object.entries(clause).map(([key, value]) => [key, add(value, `${op}.${key}`, op === '$pull' || op === '$pullAll')]);

		if (isPicked(op, seed)) held.push([`zu${added++}`, undefined]);

		return [op, objectOf(clause, held)];
	});

	if (isPicked('', seed) && !Object.hasOwn(update, '$set')) entries.push(['$set', undefined]);

	return objectOf(update, entries);
}

describe('parseUpdate({ ignoreUndefined })', () => {
	const read = (update: unknown, arrayFilters?: readonly unknown[]) => serialize(parseUpdate(update, { arrayFilters, ignoreUndefined: true }));

	it('reads a key holding undefined as absent: a set path beside an object it would conflict with', () => {
		const update = { $set: { 'config': { host: 'h', password: 'pw' }, 'config.password': undefined } };

		assert.equal(codeOf(() => parseUpdate(update)), 'PathConflict');
		assert.ok(isSameClause(read(update), { $set: { config: { host: 'h', password: 'pw' } } }));
	});

	it('leaves out a key at any depth of what an entry holds, keeps an object it empties, and keeps a list\'s elements', () => {
		assert.ok(isSameClause(read({ $set: { b: { c: undefined } } }), { $set: { b: {} } }));
		assert.ok(isSameClause(read({ $set: { a: undefined } }), { $set: {} }));
		assert.ok(isSameClause(read({ $set: { a: [undefined, { k: undefined, n: 1 }] } }), { $set: { a: [undefined, { n: 1 }] } }));
		assert.ok(isSameClause(read({ $set: { a: [[{ k: undefined }]] } }), { $set: { a: [[{}]] } }));
	});

	it('leaves out an entry of any operator, and a clause, that holds undefined', () => {
		assert.ok(isSameClause(read({ $unset: { a: undefined, b: '' } }), { $unset: { b: '' } }));
		assert.ok(isSameClause(read({ $push: { a: { k: undefined } } }), { $push: { a: {} } }));
		assert.equal(codeOf(() => parseUpdate({ $inc: { a: undefined } })), 'InvalidOperand');
		assert.ok(isSameClause(read({ $inc: { a: undefined, b: 1 } }), { $inc: { b: 1 } }));
		assert.ok(isSameClause(read({ $rename: { a: undefined }, $set: { b: 1 } }), { $rename: {}, $set: { b: 1 } }));
		assert.ok(isSameClause(read({ $pull: { a: undefined }, $set: { b: 1 } }), { $pull: {}, $set: { b: 1 } }));
		assert.ok(isSameClause(read({ $inc: { a: 1 }, $set: undefined }), { $inc: { a: 1 } }));
		assert.equal(codeOf(() => parseUpdate({ $set: undefined }, { ignoreUndefined: true })), 'InvalidClause');
		assert.ok(isSameClause(read({ $push: { a: { $each: [{ k: undefined }], $slice: undefined } } }), { $push: { a: { $each: [{}] } } }));
	});

	it('reads a Map as the driver writes it: its keys holding undefined left out, and below them', () => {
		const read = (update: unknown) => serialize(parseUpdate(update, { ignoreUndefined: true }));

		assert.ok(isSameClause(read({ $set: { a: new Map<string, unknown>([['k', undefined], ['n', 1]]) } }), { $set: { a: new Map([['n', 1]]) } }));
		assert.ok(isSameClause(read({ $set: { a: new Map([['o', { x: undefined, y: 1 }]]) } }), { $set: { a: new Map([['o', { y: 1 }]]) } }));
		assert.ok(isSameClause(read({ $set: { a: { m: new Map([['k', undefined]]) } } }), { $set: { a: { m: new Map() } } }));
		assert.ok(isSameClause(read({ $pull: { a: new Map([['k', undefined]]) } }), { $pull: { a: new Map([['k', undefined]]) } }));
		assert.ok(isSameClause(serialize(parseDocument({ a: new Map<string, unknown>([['k', undefined], ['n', 1]]) }, { ignoreUndefined: true })), { a: new Map([['n', 1]]) }));
	});

	it('keeps undefined in a condition: $pull\'s, $pullAll\'s, the array filters', () => {
		assert.ok(isSameClause(read({ $pull: { a: { k: undefined, n: 1 } } }), { $pull: { a: { k: undefined, n: 1 } } }));
		assert.ok(isSameClause(read({ $pullAll: { a: [{ k: undefined }] } }), { $pullAll: { a: [{ k: undefined }] } }));

		const tree = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1, 'e.m': undefined }], ignoreUndefined: true });

		assert.ok(tree.form === 'operators' && isSameClause(serialize(tree.arrayFilters[0] as never), { 'e.k': 1, 'e.m': undefined }));
	});

	it('keeps a prototype, a DBRef\'s other keys, and every value of a class whole', () => {
		const bare = Object.assign(Object.create(null) as object, { a: 1, b: undefined });
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		const readBack = read({ $set: { at: new Date(0), id: bsonStandIn('ObjectId', 'aa'.repeat(12)), o: bare, ref: { $ref: 'users', $id: 'u1', $db: undefined } } }) as { $set: Record<string, unknown> };

		assert.equal(Object.getPrototypeOf(readBack.$set['o']), null);
		assert.ok(isSameClause(readBack.$set['o'], Object.assign(Object.create(null) as object, { a: 1 })));
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		assert.ok(isSameClause(readBack.$set['ref'], { $ref: 'users', $id: 'u1' }));
		assert.ok(readBack.$set['at'] instanceof Date);
	});

	it('never writes to the statement it reads, and reads one holding none as without the option', () => {
		const update = { $pull: { tags: { k: undefined } }, $set: { a: { b: undefined, c: [{ d: undefined }] } } };
		const given = cloneClause(update);

		read(update);
		assert.ok(isSameClause(update, given));

		const none = { $inc: { n: 1 }, $set: { a: { b: [1, { c: 2 }] } } };

		assert.ok(isSameClause(read(none), serialize(parseUpdate(none))));
	});

	it('reads a node shared down 20 levels once, and shares its copy wherever the node sat', () => {
		for (const leafKeys of [{}, { u: undefined }]) {
			let reads = 0;
			const leaf = Object.defineProperty({ ...leafKeys }, 'x', { enumerable: true, get: () => ++reads });
			let shared: object = leaf;

			for (let level = 0; level < 20; level++) shared = { l: shared, r: shared };

			const started = performance.now();
			const update = parseUpdate({ $pull: { b: shared }, $set: { a: shared } }, { ignoreUndefined: true });
			const document = parseDocument({ a: shared }, { ignoreUndefined: true });
			// Each way a node is read, its copy is shared: below $set and the document, and below $pull, a condition.
			const { $pull: { b: pull }, $set: { a: set } } = serialize(update) as { $pull: { b: Record<string, any> }, $set: { a: Record<string, any> } };
			const kept = (serialize(document) as { a: Record<string, any> }).a;

			assert.equal(reads, 2, 'the leaf read once by each parse');
			assert.ok(performance.now() - started < 500, `${performance.now() - started}ms`);
			assert.equal(set['l'], set['r']);
			assert.equal(kept['l'], kept['r']);
			const leafOf = (node: Record<string, any>) => Array.from({ length: 20 }).reduce<Record<string, any>>(held => held['l'], node);

			assert.equal(leafOf(set)['x'], 1);
			assert.ok(!('u' in leafOf(set)) && !('u' in leafOf(kept)));
			assert.equal('u' in leafOf(pull), 'u' in leafKeys, 'a condition keeps undefined');
		}
	});

	it('reads a pipeline as given, and a constant mapValues maps into one', () => {
		const pipeline = [{ $set: { a: 1 } }];

		assert.ok(isSameClause(read(pipeline), pipeline));

		const mapped = mapValues(parseUpdate([{ $set: { a: { $literal: { k: 1 } } } }], { ignoreUndefined: true }), pathMatcher(['a']), () => ({ k: undefined, n: 1 }));

		assert.ok(isSameClause(serialize(mapped), [{ $set: { a: { k: undefined, n: 1 } } }]));
	});

	it('is kept by the tree: what setEntry adds and mapValues returns is read so too', () => {
		const tree = parseUpdate({ $push: { xs: { $each: [1] } }, $set: { a: { x: 1, y: 2 } } }, { ignoreUndefined: true });

		assert.ok(isSameClause(serialize(setEntry(tree, { op: '$set', path: 'b', value: { c: undefined, d: 1 } })), { $push: { xs: { $each: [1] } }, $set: { a: { x: 1, y: 2 }, b: { d: 1 } } }));
		assert.equal(codeOf(() => setEntry(tree, { op: '$set', path: 'b', value: undefined })), 'TransformRefused');
		assert.ok(isSameClause(serialize(mapValues(tree, pathMatcher(['a.x']), () => undefined)), { $push: { xs: { $each: [1] } }, $set: { a: { y: 2 } } }));
		assert.ok(isSameClause(serialize(mapValues(tree, pathMatcher(['a']), () => ({ k: undefined }))), { $push: { xs: { $each: [1] } }, $set: { a: {} } }));
		assert.equal(codeOf(() => mapValues(tree, pathMatcher(['a']), () => undefined)), 'TransformRefused');
		assert.ok(isSameClause(serialize(mapValues(tree, pathMatcher(['xs']), () => undefined)), { $push: { xs: { $each: [undefined] } }, $set: { a: { x: 1, y: 2 } } }));
		assert.ok(isSameClause(serialize(moveEntry(tree, { op: '$set', path: 'a' }, '$setOnInsert')), { $push: { xs: { $each: [1] } }, $setOnInsert: { a: { x: 1, y: 2 } } }));

		const plain = parseUpdate({ $set: { a: { x: 1 } } });

		assert.ok(isSameClause(serialize(mapValues(plain, pathMatcher(['a.x']), () => undefined)), { $set: { a: { x: undefined } } }));
	});

	it('refuses an option that is no boolean, as a programmer\'s mistake', () => {
		assert.throws(() => parseUpdate({ $set: { a: 1 } }, { ignoreUndefined: 'yes' as never }), TypeError);
		assert.throws(() => parseDocument({ a: 1 }, { ignoreUndefined: 1 as never }), TypeError);
	});

	it('equals a parse of the statement with those keys taken out by hand', async (context) => {
		const operators = arbUpdate().filter(({ update }) => !Array.isArray(update));
		let changed = 0;

		await fc.assert(fc.property(operators, fc.integer(), ({ arrayFilters, update }, seed) => {
			const given = withUndefined(update as Record<string, unknown>, seed);
			const before = cloneClause(given);
			const byHand = ignoredByHand(given);
			const expected = outcome(() => parseUpdate(byHand, { arrayFilters }));
			const got = outcome(() => parseUpdate(given, { arrayFilters, ignoreUndefined: true }));

			assert.equal(got.code, expected.code, JSON.stringify(given));
			if (got.code === undefined) {
				assert.ok(isSameClause(got.written, expected.written), JSON.stringify(given));
				assert.ok(isSameClause(got.written, byHand), 'written back as read');
			}
			assert.ok(isSameClause(given, before), 'the statement given is untouched');
			if (!isSameClause(byHand, given)) changed++;
		}), { numRuns: NUM_RUNS });

		context.diagnostic(`${changed} of ${NUM_RUNS} statements held undefined`);
		assert.ok(changed > NUM_RUNS / 3, `${changed} statements held undefined`);
	});
});

describe('parseUpdate() with nothing to shape', () => {
	it('reads as without the options: no undefined, flatten taking nothing', async () => {
		await fc.assert(fc.property(arbUpdate(), ({ arrayFilters, update }) => {
			const expected = outcome(() => parseUpdate(update, { arrayFilters }));
			const got = outcome(() => parseUpdate(update, { arrayFilters, flatten: () => false }));

			assert.equal(got.code, expected.code);
			assert.ok(isSameClause(got.written, expected.written));
			if (!holdsUndefined(update)) assert.ok(isSameClause(outcome(() => parseUpdate(update, { arrayFilters, ignoreUndefined: true })).written, expected.written));
		}), { numRuns: NUM_RUNS });
	});
});

describe('parseDocument({ ignoreUndefined })', () => {
	it('leaves out a key holding undefined at any depth, the row\'s own fields among them; a list keeps its elements', () => {
		const document = parseDocument({ _id: undefined, a: undefined, b: { c: undefined, d: [undefined, { e: undefined }] } }, { ignoreUndefined: true });

		assert.ok(isSameClause(serialize(document), { b: { d: [undefined, {}] } }));
		assert.ok(isSameClause(serialize(mapValues(document, pathMatcher(['b']), () => undefined)), {}));
		assert.ok(isSameClause(serialize(mapValues(document, pathMatcher(['b']), () => ({ f: undefined, g: 1 }))), { b: { g: 1 } }));
		assert.ok(isSameClause(serialize(parseDocument({ a: undefined })), { a: undefined }));
		// The row's _id mapped to undefined would leave the row an _id the driver makes up: refused.
		assert.throws(() => mapValues(parseDocument({ _id: 'r1', b: 1 }, { ignoreUndefined: true }), pathMatcher(['_id']), () => undefined), { code: 'TransformRefused', path: '_id' });
	});

	it('equals a parse of the document with those keys taken out by hand', async () => {
		await fc.assert(fc.property(fc.dictionary(fc.constantFrom('a', 'b', 'c', 'n'), arbValue, { maxKeys: 4 }), (document) => {
			assert.ok(isSameClause(serialize(parseDocument(document, { ignoreUndefined: true })), serialize(parseDocument(definedByHand(document)))));
		}), { numRuns: NUM_RUNS });
	});
});

describe('parseUpdate({ flatten })', () => {
	const taken = (...paths: string[]) => (path: FieldPath) => paths.includes(path.raw);
	const read = (update: unknown, flatten: (path: FieldPath, op: '$set' | '$setOnInsert') => boolean) => serialize(parseUpdate(update, { flatten }));

	it('reads an object it takes as its fields, in the object\'s place and order', () => {
		// eslint-disable-next-line perfectionist/sort-objects -- The order is what the example shows.
		assert.ok(isSameClause(read({ $set: { a: 1, name: { first: 'x', last: '' }, b: 2 } }, taken('name')), { $set: { 'a': 1, 'name.first': 'x', 'name.last': '', 'b': 2 } }));
	});

	it('reads the object before the paths are checked against one another', () => {
		const update = { $set: { 'name': { first: 'a' }, 'name.last': 'b' } };

		assert.equal(codeOf(() => parseUpdate(update)), 'PathConflict');
		assert.ok(isSameClause(read(update, taken('name')), { $set: { 'name.first': 'a', 'name.last': 'b' } }));
		assert.equal(codeOf(() => parseUpdate({ $set: { 'name': { first: 'a' }, 'name.first': 'b' } }, { flatten: taken('name') })), 'PathConflict');
		assert.equal(codeOf(() => parseUpdate({ $set: { name: { first: 'a' } }, $unset: { 'name.first': '' } }, { flatten: taken('name') })), 'PathConflict');
	});

	it('asks again below an object it takes, and keeps whole one it doesn\'t', () => {
		const update = { $set: { name: { parts: { given: 'g' }, title: { short: 't' } } } };

		assert.ok(isSameClause(read(update, taken('name', 'name.parts')), { $set: { 'name.parts.given': 'g', 'name.title': { short: 't' } } }));
	});

	it('reads {} it takes as no entry', () => {
		assert.ok(isSameClause(read({ $set: { meta: {} } }, taken('meta')), { $set: {} }));
		assert.ok(isSameClause(read({ $set: { a: 1, meta: {} } }, taken('meta')), { $set: { a: 1 } }));
	});

	it('asks of plain objects $set and $setOnInsert write alone, with the path read as the entry\'s, and the operator', () => {
		const asked: string[] = [];
		const ask = (path: FieldPath, op: string) => {
			asked.push(`${op} ${path.raw}`);

			return true;
		};

		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		parseUpdate({ $max: { m: { a: 1 } }, $push: { p: { a: 1 } }, $set: { at: new Date(0), d: { $ref: 'u', $id: 'x' }, id: bsonStandIn('ObjectId', 'ab'.repeat(12)), list: [{ a: 1 }], n: null, o: { a: 1 } }, $setOnInsert: { s: { a: 1 } } }, { flatten: ask });
		assert.deepEqual(asked, ['$set o', '$setOnInsert s']);

		const model = modelClauses(z.object({ labels: z.record(z.string(), z.object({ en: z.string() })) }));
		const paths: FieldPath[] = [];

		model.parseUpdate({ $set: { 'labels.2024': { en: 'x' } } }, { flatten: (path) => {
			paths.push(path);

			return true;
		} });
		assert.deepEqual(paths.map(path => path.segments.map(segment => segment.kind)), [['field', 'key']]);
	});

	it('refuses an object it takes holding a key no path can name', () => {
		for (const key of ['a.b', '', '$x', '__proto__', 'constructor', 'prototype']) {
			const value = Object.defineProperty({}, key, { enumerable: true, value: 1 });

			assert.throws(() => parseUpdate({ $set: { meta: value } }, { flatten: taken('meta') }), { code: 'TransformRefused', path: 'meta' }, key);
			assert.equal(codeOf(() => parseUpdate({ $set: { meta: value } }, { flatten: () => false })), undefined, key);
		}
	});

	it('refuses digits in an object it takes, which a path would read as a list\'s position, but a key a schema reads as a record\'s', () => {
		// Set whole, `a` holds a field '0'; as `a.0`, mongod would write a list's first element.
		assert.throws(() => parseUpdate({ $set: { a: { 0: 1 } } }, { flatten: taken('a') }), { code: 'TransformRefused', path: 'a' });

		const model = modelClauses(z.object({ labels: z.record(z.string(), z.string()), lines: z.array(z.string()) }));

		assert.ok(isSameClause(serialize(model.parseUpdate({ $set: { labels: { 2024: 'x' } } }, { flatten: taken('labels') })), { $set: { 'labels.2024': 'x' } }));
		assert.throws(() => model.parseUpdate({ $set: { lines: { 0: 'x' } } }, { flatten: taken('lines') }), { code: 'TransformRefused', path: 'lines' });

		// A field the schema declares in digits is a field: `obj0.0` reads field, field.
		const declared = modelClauses(z.object({ obj0: z.object({ 0: z.number() }) }));

		assert.ok(isSameClause(serialize(declared.parseUpdate({ $set: { obj0: { 0: 1 } } }, { flatten: taken('obj0') })), { $set: { 'obj0.0': 1 } }));
	});

	it('with ignoreUndefined: the set path beside the object that held it written as two fields', () => {
		const update = { $set: { 'config': { host: 'h', password: 'pw' }, 'config.password': undefined } };

		assert.ok(isSameClause(serialize(parseUpdate(update, { flatten: taken('config'), ignoreUndefined: true })), { $set: { 'config.host': 'h', 'config.password': 'pw' } }));
		assert.ok(isSameClause(serialize(parseUpdate({ $set: { config: { host: undefined } } }, { flatten: taken('config'), ignoreUndefined: true })), { $set: {} }));
	});

	it('isn\'t kept by the tree, and reads neither a pipeline nor what it refuses first', () => {
		const tree = parseUpdate({ $set: { a: 1 } }, { flatten: () => true });

		assert.ok(isSameClause(serialize(setEntry(tree, { op: '$set', path: 'name', value: { first: 'x' } })), { $set: { a: 1, name: { first: 'x' } } }));
		assert.ok(isSameClause(read([{ $set: { name: { first: 'x' } } }], () => true), [{ $set: { name: { first: 'x' } } }]));
		assert.equal(codeOf(() => parseUpdate({ $foo: { a: 1 }, $set: { meta: { $x: 1 } } }, { flatten: () => true })), 'UnknownOperator');
	});

	it('refuses a test that is no function, or answers no boolean, as a programmer\'s mistake', () => {
		assert.throws(() => parseUpdate({ $set: { a: 1 } }, { flatten: true as never }), TypeError);
		assert.throws(() => parseUpdate({ $set: { a: { b: 1 } } }, { flatten: (() => 'yes') as never }), TypeError);
	});

	it('equals a parse of the statement flattened by hand, in the same key order', async (context) => {
		const objects = fc.letrec<{ value: unknown }>(tie => ({
			value: fc.oneof(
				{ depthSize: 'small', maxDepth: 3 },
				{ arbitrary: arbValue, weight: 2 },
				{ arbitrary: fc.dictionary(fc.constantFrom('a', 'b', 'first', 'last', '0', 'a', 'b', 'first', 'last', 'a.b', ''), tie('value'), { maxKeys: 3 }), weight: 3 }
			)
		})).value;
		const statements: fc.Arbitrary<UpdateCase> = fc.oneof(
			{ arbitrary: arbUpdate({ values: objects }).filter(({ update }) => !Array.isArray(update)), weight: 1 },
			{ arbitrary: fc.record({ update: fc.record({ $set: fc.dictionary(fc.constantFrom('a', 'a.b', 'a.first', 'name', 'name.first', 'b'), objects, { maxKeys: 4, minKeys: 1 }) }) }), weight: 2 }
		);
		const counts = { flattened: 0, refused: 0, same: 0 };

		// The refusals a parse makes once every entry is read: an entry before the refused one can't have made them first.
		const atTheEnd = new Set<ClauseErrorCode | undefined>(['MissingArrayFilter', 'PathConflict', undefined, 'UnusedArrayFilter']);

		// A DBRef is a value of its own, never taken apart (pinned above): the hand reading doesn't know one.
		await fc.assert(fc.property(statements.filter(({ update }) => !JSON.stringify(update).includes('"$ref"')), fc.integer(), ({ arrayFilters, update }, seed) => {
			const given = update as Record<string, unknown>;
			const before = cloneClause(given);
			const test = (path: string, op: string) => isPicked(`${op}${path}`, seed);
			const { refusal, statement: byHand } = flattenedByHand(given, test);
			const got = outcome(() => parseUpdate(given, { arrayFilters, flatten: (path, op) => test(path.raw, op) }));

			assert.ok(isSameClause(given, before), 'the statement given is untouched');
			if (refusal) {
				const readBefore = outcome(() => parseUpdate(refusal.readBefore, { arrayFilters }));
				const isFirst = Object.keys(refusal.readBefore).length === 0 || atTheEnd.has(readBefore.code);

				// Refused where the hand reading refuses, at the object's path, unless an entry read before was refused first.
				assert.equal(got.code, isFirst ? refusal.code : readBefore.code, JSON.stringify(given));
				if (isFirst && refusal.path !== undefined) assert.equal(got.path, refusal.path, JSON.stringify(given));
				counts.refused++;
				return;
			}

			const expected = outcome(() => parseUpdate(byHand!, { arrayFilters }));

			assert.equal(got.code, expected.code, JSON.stringify(given));
			if (got.code !== undefined) return;
			assert.ok(isSameClause(got.written, expected.written), JSON.stringify(given));
			assert.ok(isSameClause(got.written, byHand), 'written back as read, in its order');
			if (isSameClause(byHand!, given)) counts.same++;
			else counts.flattened++;
		}), { numRuns: NUM_RUNS * 2 });

		context.diagnostic(JSON.stringify(counts));
		assert.ok(counts.flattened > NUM_RUNS / 6, JSON.stringify(counts));
		assert.ok(counts.refused > 10, JSON.stringify(counts));
	});
});
