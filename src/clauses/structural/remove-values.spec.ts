/**
 * `removeValues`: plan 08's examples and edges, and a single pass compared with removing one value at a time, the
 * deepest first, until none goes, over drawn updates and documents.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import type { DocumentTree, UpdateEntry, UpdateTree, ValueSite } from '../index.js';

import { arbDocument, arbUpdate, arbValue, bsonStandIn, cloneClause, isSameClause } from '../../testing/index.js';
import { modelClauses } from '../../zod/index.js';
import { isClauseTree, parseDocument, parseFilter, parseUpdate, pathMatcher, removeValues, serialize } from '../index.js';

const NUM_RUNS = 300;

/** Whether `value` holds nothing: `''`, `null`, an empty list or an empty plain object. */
function isEmpty(value: unknown): boolean {
	if (value === '' || value === null) return true;
	if (Array.isArray(value)) return value.length === 0;

	return isPlain(value) && Object.keys(value).length === 0;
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

const empty = (site: ValueSite) => isEmpty(site.value);

/**
 * A value the oracle takes apart one value at a time: a list's items keep the index they were read at, and an object
 * whether a removal changed it, which writes it back as a plain object, as `mapValues` writes one.
 */
type Held = { changed: boolean, entries: [string, Held][], kind: 'object', like: object } | { items: { held: Held, index: number }[], kind: 'list' } | { kind: 'leaf', value: unknown };

/** The value at `field` (positions left out) and `raw` (as read) a test takes: by the value and the field, the index as read too, or both. */
type Take = (field: string, raw: string, value: unknown) => boolean;

function entriesOf(tree: UpdateTree): UpdateEntry[] {
	return tree.form === 'operators' ? tree.clauses.flatMap(clause => clause.entries) : [];
}

function entryValue(entry: UpdateEntry): unknown {
	switch (entry.op) {
		case '$addToSet':
		case '$push': return entry.form === 'one' ? entry.value : entry.each;
		case '$max':
		case '$min':
		case '$set':
		case '$setOnInsert': return entry.value;
		default: return undefined;
	}
}

function heldOf(value: unknown): Held {
	if (Array.isArray(value)) return { items: value.map((item, index) => ({ held: heldOf(item), index })), kind: 'list' };
	if (isPlain(value)) return { changed: false, entries: Object.entries(value).map(([key, item]) => [key, heldOf(item)]), kind: 'object', like: value };

	return { kind: 'leaf', value };
}

/** What the oracle writes `entry` back as once it has removed what lies below it; `undefined` for an entry it doesn't ask of. */
function oracleEntry(entry: UpdateEntry, take: Take): unknown {
	switch (entry.op) {
		case '$addToSet':
		case '$push':
			// The items `$each` adds are values below the entry, each at its path; a value pushed alone is the entry's own.
			return entry.form === 'one' ? untilStable(entry.value, entry.path, take) : untilStable(entry.each, entry.path, take, true);
		case '$max':
		case '$min':
		case '$set':
		case '$setOnInsert':
			return untilStable(entry.value, entry.path, take);
		default: return undefined;
	}
}

/**
 * Takes out one value below `held`, at `field` and `raw`, that `take` claims, the first met children first, as it is
 * then: whether one was. `isEach`: a list of the items `$each` adds, each at the list's own path.
 */
function parses(read: () => unknown): boolean {
	try {
		read();

		return true;
	} catch {
		return false;
	}
}

function removeOne(held: Held, field: string, raw: string, take: Take, isEach = false): boolean {
	if (held.kind === 'list') {
		for (const [at, { held: item, index }] of held.items.entries()) {
			const itemRaw = isEach ? raw : `${raw}.${index}`;

			if (removeOne(item, field, itemRaw, take)) return true;
			if (take(field, itemRaw, valueOf(item))) {
				held.items.splice(at, 1);
				return true;
			}
		}
	} else if (held.kind === 'object') {
		for (const [at, [key, item]] of held.entries.entries()) {
			const keyField = field === '' ? key : `${field}.${key}`;
			const keyRaw = raw === '' ? key : `${raw}.${key}`;

			if (removeOne(item, keyField, keyRaw, take)) {
				held.changed = true;
				return true;
			}
			if (take(keyField, keyRaw, valueOf(item))) {
				held.entries.splice(at, 1);
				held.changed = true;
				return true;
			}
		}
	}

	return false;
}

function testOf(seed: number): Take {
	const shape = (value: unknown) => (Array.isArray(value) ? `[${value.length}]` : isPlain(value) ? `{${Object.keys(value).join(',')}}` : typeof value === 'object' ? 'value' : `${typeof value}:${String(value)}`);

	// By the value and the field; by the path as read, its indexes; or by both.
	switch (Math.abs(seed) % 3) {
		case 0: return (field, _raw, value) => isEmpty(value) || isPicked(`${field}|${shape(value)}`, seed);
		case 1: return (_field, raw, value) => isEmpty(value) || isPicked(`${raw}|${shape(value)}`, seed);
		default: return (field, raw, value) => isPicked(`${field}|${raw}|${shape(value)}`, seed);
	}
}

/** `value` at `path` with what lies below it removed one value at a time until none goes; `value` itself isn't asked. */
function untilStable(value: unknown, path: { field: string, raw: string }, take: Take, isEach = false): unknown {
	const held = heldOf(value);

	while (removeOne(held, path.field, path.raw, take, isEach));

	return valueOf(held);
}

function valueOf(held: Held): unknown {
	switch (held.kind) {
		case 'leaf': return held.value;
		case 'list': return held.items.map(({ held: item }) => valueOf(item));
		case 'object': {
			const value = (held.changed ? {} : Object.create(Object.getPrototypeOf(held.like) as null | object)) as Record<string, unknown>;

			for (const [key, item] of held.entries) Object.defineProperty(value, key, { configurable: true, enumerable: true, value: valueOf(item), writable: true });

			return value;
		}
	}
}

describe('removeValues()', () => {
	it('takes a key out of its object and an element out of its list, at any depth below an entry', () => {
		const tree = parseUpdate({ $set: { lines: [{ note: '', qty: 1 }, {}], meta: { a: { b: '' } }, name: 'x' } });

		assert.ok(isSameClause(serialize(removeValues(tree, () => true, empty)), { $set: { lines: [{ qty: 1 }], meta: {}, name: 'x' } }));
	});

	it('asks a value once what it holds has been, so one pass leaves nothing it would take', () => {
		const tree = parseUpdate({ $set: { a: { b: { c: [{ d: '' }] } } } });
		const asked: string[] = [];
		const removed = removeValues(tree, () => true, (site) => {
			asked.push(`${site.path.raw} ${JSON.stringify(site.value)}`);

			return isEmpty(site.value);
		});

		assert.deepEqual(asked, ['a.b.c.0.d ""', 'a.b.c.0 {}', 'a.b.c []', 'a.b {}']);
		assert.ok(isSameClause(serialize(removed), { $set: { a: {} } }));
		assert.equal(removeValues(removed, () => true, empty), removed);
	});

	it('leaves an entry\'s own value to the entry transforms, and keeps an entry it empties', () => {
		const tree = parseUpdate({ $push: { one: '', tags: { $each: ['', 'x', {}], $slice: 3 } }, $set: { a: '', b: { c: '' } }, $setOnInsert: { s: [''] } });

		assert.ok(isSameClause(serialize(removeValues(tree, () => true, empty)), { $push: { one: '', tags: { $each: ['x'], $slice: 3 } }, $set: { a: '', b: {} }, $setOnInsert: { s: [] } }));
		assert.ok(isSameClause(serialize(removeValues(parseUpdate({ $push: { tags: { $each: [''] } } }), () => true, empty)), { $push: { tags: { $each: [] } } }));
	});

	it('never asks of a condition or of what no value stores', () => {
		const tree = parseUpdate({ $currentDate: { at: true }, $inc: { n: 1 }, $pull: { xs: { k: '' } }, $pullAll: { ys: [''] }, $rename: { r: 'q' }, $unset: { u: '' } }, { arrayFilters: [] });

		assert.equal(removeValues(tree, () => true, () => true), tree);
	});

	it('hands each value its path, an element\'s index as read, and the operator that stores it', () => {
		const sites: string[] = [];

		removeValues(parseUpdate({ $max: { m: { k: 1 } }, $set: { xs: ['', 'a', ''] } }), () => true, (site) => {
			sites.push(`${site.op} ${site.path.raw} ${site.role}`);

			return site.value === '';
		});
		assert.deepEqual(sites, ['$max m.k stored', '$set xs.0 stored', '$set xs.1 stored', '$set xs.2 stored']);
	});

	it('asks only at paths the matcher matches', () => {
		const tree = parseUpdate({ $set: { a: { note: '', other: '' }, b: { note: '' } } });

		assert.ok(isSameClause(serialize(removeValues(tree, pathMatcher(['a.note']), empty)), { $set: { a: { other: '' }, b: { note: '' } } }));
		assert.ok(isSameClause(serialize(removeValues(tree, pathMatcher(['a'], { relation: 'within' }), empty)), { $set: { a: {}, b: { note: '' } } }));
		assert.throws(() => removeValues(tree, pathMatcher(['a'], { relation: 'covers' }), empty), { code: 'InvalidClause' });
	});

	it('writes an object it changes as a plain one, as mapValues does, and keeps a DBRef and every value of a class whole', () => {
		const bare = Object.assign(Object.create(null) as object, { a: '', b: 1 });
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		const tree = parseUpdate({ $set: { at: new Date(0), id: bsonStandIn('ObjectId', 'ab'.repeat(12)), o: bare, ref: { $ref: '', $id: '' } } });
		const removed = serialize(removeValues(tree, () => true, empty)) as { $set: Record<string, unknown> };

		assert.equal(Object.getPrototypeOf(removed.$set['o']), Object.prototype);
		assert.equal(Object.getPrototypeOf((serialize(removeValues(tree, () => true, () => false)) as { $set: Record<string, unknown> }).$set['o']), null);
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		assert.ok(isSameClause(removed.$set['ref'], { $ref: '', $id: '' }));
		assert.ok(removed.$set['at'] instanceof Date);
	});

	it('refuses a value left in an _id mongod would refuse', () => {
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		const tree = parseUpdate({ $set: { _id: { $ref: 'u', $id: 'x', k: '' } } });

		assert.throws(() => removeValues(tree, () => true, site => site.path.raw === '_id.$id'), { code: 'OperatorSegment' });
	});

	it('refuses to take a document\'s _id, which the row keeps, as mapValues refuses one mapped to undefined', () => {
		assert.throws(() => removeValues(parseDocument({ _id: '', x: 1 }), () => true, site => site.value === ''), { code: 'TransformRefused', path: '_id' });
		assert.ok(isSameClause(serialize(removeValues(parseDocument({ _id: { a: '', b: 1 }, x: 1 }), () => true, site => site.value === '')), { _id: { b: 1 }, x: 1 }));
	});

	it('takes a document\'s fields too, its top-level ones among them', () => {
		const document = parseDocument({ a: '', b: { c: '' }, d: 1, e: [{}] });

		assert.ok(isSameClause(serialize(removeValues(document, () => true, empty)), { d: 1 }));
		assert.equal(removeValues(document, () => true, () => false), document);
	});

	it('refuses a filter and a pipeline, and a test that is no function or answers no boolean', () => {
		assert.throws(() => removeValues(parseFilter({ a: '' }) as never, () => true, empty), TypeError);
		assert.throws(() => removeValues(parseUpdate([{ $set: { a: '' } }]), () => true, empty), { code: 'TransformRefused' });
		assert.throws(() => removeValues(parseUpdate({ $set: { a: { b: 1 } } }), () => true, 'yes' as never), TypeError);
		assert.throws(() => removeValues(parseUpdate({ $set: { a: { b: 1 } } }), () => true, (() => 1) as never), TypeError);
	});

	it('in one pass equals removing until stable, leaving the tree and its values as they were', async (context) => {
		const keys = fc.constantFrom('a', 'b', 'note');
		const held = fc.oneof(arbValue, fc.array(arbValue, { maxLength: 3 }), fc.dictionary(keys, arbValue, { maxKeys: 2 }));
		const values = fc.oneof({ arbitrary: arbValue, weight: 1 }, { arbitrary: fc.dictionary(keys, held, { maxKeys: 3 }), weight: 2 }, { arbitrary: fc.array(held, { maxLength: 3 }), weight: 1 });
		// Read by a schema, an entry's path holds a record's key in its field and a list's index out of it.
		const model = modelClauses(z.object({ a: z.any(), b: z.any(), c: z.any(), labels: z.record(z.string(), z.any()), lines: z.array(z.any()), tags: z.array(z.any()) }));
		const statements = fc.oneof(
			arbUpdate({ values }).filter(({ update }) => !Array.isArray(update)).map(drawn => ({ ...drawn, isModel: false })),
			fc.record({ update: fc.record({ $set: fc.dictionary(fc.constantFrom('a', 'b', 'c'), values, { maxKeys: 3, minKeys: 1 }) }) }).map(drawn => ({ ...drawn, isModel: false })),
			fc.record({ update: fc.record({ $push: fc.dictionary(fc.constantFrom('tags', 'c'), fc.array(values, { maxLength: 3 }).map(each => ({ $each: each })), { maxKeys: 1, minKeys: 1 }), $set: fc.dictionary(fc.constantFrom('a', 'labels.2024', 'lines.0', 'labels.x'), values, { maxKeys: 3, minKeys: 1 }) }) }).map(drawn => ({ ...drawn, isModel: true }))
		) as fc.Arbitrary<{ arrayFilters?: readonly object[], isModel: boolean, update: object }>;
		const counts = { changed: 0, ignoringUndefined: 0, model: 0, same: 0 };

		// A DBRef is a value of its own, never taken apart (pinned above): the oracle doesn't know one.
		await fc.assert(fc.property(statements.filter(({ update }) => !JSON.stringify(update).includes('"$ref"')), fc.integer(), fc.boolean(), ({ arrayFilters, isModel, update }, seed, ignoreUndefined) => {
			const given = cloneClause(update);
			const parse = (ignore: boolean) => isModel ? model.parseUpdate(update, { arrayFilters, ignoreUndefined: ignore }) : parseUpdate(update, { arrayFilters, ignoreUndefined: ignore });

			// A drawn statement can parse only with its undefined entries kept: dropped, they leave an array filter unused.
			fc.pre(!ignoreUndefined || parses(() => parse(true)));

			const tree = parse(ignoreUndefined);
			const written = serialize(tree);
			const take = testOf(seed);
			const isMatched = (field: string) => !isPicked(field, seed + 1) || isPicked(field, seed + 2);
			const test = (site: ValueSite) => take(site.path.field, site.path.raw, site.value);
			const removed = removeValues(tree, path => isMatched(path.field), test);

			assert.ok(isClauseTree(removed));
			assert.ok(isSameClause(serialize(tree), written), 'the tree is untouched');
			assert.ok(isSameClause(update, given), 'the values given are untouched');
			// A second pass reads the indexes anew, as the list now holds them: stable for a test that reads none.
			if (Math.abs(seed) % 3 === 0) assert.equal(removeValues(removed, path => isMatched(path.field), test), removed, 'stable after one pass');

			const after = entriesOf(removed);

			for (const [index, entry] of entriesOf(tree).entries()) {
				const expected = oracleEntry(entry, (field, raw, value) => isMatched(field) && take(field, raw, value));

				if (expected === undefined) assert.equal(after[index], entry);
				else assert.ok(isSameClause(entryValue(after[index]!), expected), `${JSON.stringify(serialize(tree))} at ${entry.path.raw}`);
			}

			if (isModel) counts.model++;
			if (ignoreUndefined) counts.ignoringUndefined++;
			if (removed === tree) counts.same++;
			else counts.changed++;
		}), { numRuns: NUM_RUNS });

		context.diagnostic(JSON.stringify(counts));
		assert.ok(counts.changed > NUM_RUNS / 4, JSON.stringify(counts));
		assert.ok(counts.model > NUM_RUNS / 5, JSON.stringify(counts));
	});

	it('on a document, in one pass equals removing until stable', async (context) => {
		const counts = { changed: 0, same: 0 };

		await fc.assert(fc.property(arbDocument(), fc.integer(), fc.boolean(), (raw, seed, ignoreUndefined) => {
			const given = cloneClause(raw);
			const document: DocumentTree = parseDocument(raw, { ignoreUndefined });
			const take = testOf(seed);
			const removed = removeValues(document, () => true, site => take(site.path.field, site.path.raw, site.value));

			assert.ok(isSameClause(raw, given), 'the values given are untouched');
			assert.ok(isSameClause(serialize(removed), untilStable(serialize(document), { field: '', raw: '' }, take)), JSON.stringify(serialize(document)));
			if (removed === document) counts.same++;
			else counts.changed++;
		}), { numRuns: NUM_RUNS });

		context.diagnostic(JSON.stringify(counts));
		assert.ok(counts.changed > NUM_RUNS / 4, JSON.stringify(counts));
	});
});
