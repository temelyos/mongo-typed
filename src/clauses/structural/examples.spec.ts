import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FieldPath, FilterClause } from '../index.js';

import { bsonStandIn } from '../../testing/index.js';
import { and, deferredParts, filterReads, flatten, mapPaths, mergeProjections, moveEntry, narrowProjection, opaqueNodes, or, parseFilter, parseProjection, parseUpdate, pathMatcher, projectionOf, removeEntries, removeFromProjection, replaceClauses, serialize, serializeArrayFilters, setEntry, split, withoutOperator } from '../index.js';

const refusedWith = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

/** An object `levels` deep: `{ x: { x: … 1 } }`. */
function nested(levels: number): unknown {
	let value: unknown = 1;

	for (let level = 0; level < levels; level++) value = { x: value };

	return value;
}

/** One rename: `from`, and what lies below it, to `to`. */
const rename = (from: string, to: string) => [{ from, to }];

describe('split', () => {
	it('moves top-level and $and clauses, holds an $or naming a claimed path whole', () => {
		const filter = parseFilter({ $and: [{ owner: 'u1' }, { status: 'open' }], $or: [{ owner: 'u2' }, { total: 1 }], owner: { $ne: null } });
		const { held, matched, rest } = split(filter, clause => clause.kind === 'field' && clause.path.raw === 'owner');

		assert.deepEqual(serialize(matched), { $and: [{ owner: 'u1' }, { owner: { $ne: null } }] });
		assert.deepEqual(serialize(rest), { $and: [{ status: 'open' }], $or: [{ owner: 'u2' }, { total: 1 }] });
		assert.equal(held.length, 1);
		assert.equal(held[0]!.kind === 'logical' && held[0]!.op, '$or');
	});

	it('reaches the top alone with through: top', () => {
		const filter = parseFilter({ $and: [{ owner: 'u1' }], owner: 'u1' });
		const { held, matched, rest } = split(filter, clause => clause.kind === 'field' && clause.path.raw === 'owner', { through: 'top' });

		assert.deepEqual(serialize(matched), { owner: 'u1' });
		assert.deepEqual(serialize(rest), { $and: [{ owner: 'u1' }] });
		assert.equal(held.length, 1);
	});

	it('counts the $and it wraps two clauses of one key in, at a filter\'s depth', () => {
		const owner = (clause: FilterClause) => clause.kind === 'field' && clause.path.raw === 'a';

		assert.deepEqual(serialize(split(parseFilter({ $and: [{ a: 1 }], a: nested(197) }), owner).matched), { $and: [{ a: 1 }, { a: nested(197) }] });
		assert.throws(() => split(parseFilter({ $and: [{ a: 1 }], a: nested(199) }), owner), refusedWith('NestingDepth'));
	});
});

describe('and() and or()', () => {
	it('count the level their wrap adds, at a filter\'s depth', () => {
		for (const fold of [and, or]) {
			assert.ok(fold(parseFilter({ a: nested(197) }), parseFilter({ b: 1 })), fold.name);
			assert.throws(() => fold(parseFilter({ a: nested(199) }), parseFilter({ b: 1 })), refusedWith('NestingDepth'), fold.name);
			// The fold sits as deep as its deepest input: a shallow input's arm is counted there too.
			assert.ok(fold(parseFilter({ a: nested(195) }), parseFilter({ b: 1 }, { outerDepth: 2 })), fold.name);
			assert.throws(() => fold(parseFilter({ a: nested(196) }), parseFilter({ b: 1 }, { outerDepth: 2 })), refusedWith('NestingDepth'), fold.name);
		}
	});
});

describe('replaceClauses', () => {
	it('replaces, drops, and collapses an emptied arm as each logical operator reads it', () => {
		const filter = parseFilter({ $and: [{ a: 1 }, { b: 1 }], $or: [{ a: 2 }, { c: 1 }], d: 1 });

		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['a']), () => null)), { $and: [{ b: 1 }], d: 1 });
		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['d']), clause => ({ ...clause, condition: { kind: 'equals', value: 2 } }))), { $and: [{ a: 1 }, { b: 1 }], $or: [{ a: 2 }, { c: 1 }], d: 2 });
		assert.throws(() => replaceClauses(parseFilter({ $nor: [{ a: 1 }] }), pathMatcher(['a']), () => null), refusedWith('TransformRefused'));
		assert.throws(() => replaceClauses(parseFilter({ a: 1, b: 1 }), pathMatcher(['b']), () => parseFilter({ a: 2 }).clauses[0]!), refusedWith('PathConflict'));
	});

	it('reads a clause below $elemMatch by its path from the root', () => {
		const filter = parseFilter({ lines: { $elemMatch: { qty: 1, sku: 'a' } } });

		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['lines.qty']), () => null)), { lines: { $elemMatch: { sku: 'a' } } });
	});

	it('gives the same tree back for the clause itself, alone in a list', () => {
		const filter = parseFilter({ a: 1, b: 2 });

		assert.equal(replaceClauses(filter, pathMatcher(['a']), clause => [clause]), filter);
	});

	it('parses a clause it adds where it lands: its depth, the planner\'s rules', () => {
		const filter = parseFilter({ $and: [{ a: 1 }] });

		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['a']), () => parseFilter({ b: nested(197) }).clauses[0]!)), { $and: [{ b: nested(197) }] });
		assert.throws(() => replaceClauses(filter, pathMatcher(['a']), () => parseFilter({ b: nested(198) }).clauses[0]!), refusedWith('NestingDepth'));
		assert.throws(() => replaceClauses(parseFilter({ $text: { $search: 'x' }, a: 1 }), pathMatcher(['a']), () => parseFilter({ $text: { $search: 'y' } }).clauses[0]!), refusedWith('PathConflict'));
		assert.throws(() => replaceClauses(parseFilter({ $nor: [{ a: 1 }, { b: 1 }] }), pathMatcher(['a']), () => parseFilter({ $text: { $search: 'y' } }).clauses[0]!), refusedWith('RefusedPlan'));
	});
});

describe('flatten', () => {
	it('lifts $and arms whose keys clash with nothing', () => {
		assert.deepEqual(serialize(flatten(parseFilter({ $and: [{ a: 1 }, { a: 2 }, { b: 1 }], c: 1 }))), { $and: [{ a: 2 }], a: 1, b: 1, c: 1 });
	});

	it('merges the $and arms it lifts with those left, never refusing a filter a parse takes', () => {
		assert.deepEqual(serialize(flatten(parseFilter({ $and: [{ $and: [{ a: 1 }, { a: 2 }] }, { a: 3 }] }))), { $and: [{ a: 3 }, { a: 2 }], a: 1 });
		assert.deepEqual(serialize(flatten(parseFilter({ $and: [{ $and: [{ a: 1 }, { a: 2 }], b: 1 }, { $and: [{ a: 3 }] }] }))), { $and: [{ a: 3 }, { a: 2 }], a: 1, b: 1 });
	});
});

describe('mapPaths', () => {
	it('renames a filter\'s, an update\'s and a projection\'s paths by prefix, `from: \'\'` the whole row', () => {
		assert.deepEqual(serialize(mapPaths(parseFilter({ $or: [{ b: 1 }], a: 1, lines: { $elemMatch: { qty: 1 } } }), rename('', 'doc'))), { '$or': [{ 'doc.b': 1 }], 'doc.a': 1, 'doc.lines': { $elemMatch: { qty: 1 } } });

		const update = mapPaths(parseUpdate({ $rename: { a: 'b' }, $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), rename('', 'doc'));

		assert.deepEqual(serialize(update), { $rename: { 'doc.a': 'doc.b' }, $set: { 'doc.xs.$[e].v': 1 } });
		assert.deepEqual(update.form === 'operators' && serializeArrayFilters(update.arrayFilters), [{ 'e.k': 1 }]);
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: { b: 1, c: 1 } }), rename('a.b', 'z'))), { 'a.c': 1, 'z': 1 });
		assert.deepEqual(serialize(mapPaths(parseFilter({ 'a.b': 1, 'ab': 1, 'c': 1 }), [{ from: 'a', to: 'x' }, { from: 'c', to: 'y.c' }])), { 'ab': 1, 'x.b': 1, 'y.c': 1 });
	});

	it('returns the same tree for an empty list or nothing renamed, and refuses renames that overlap or name no field', () => {
		for (const tree of [parseFilter({ a: 1 }), parseFilter({ $where: 'this.a > 1' }), parseUpdate([{ $set: { a: 1 } }])]) assert.equal(mapPaths(tree, []), tree);

		const filter = parseFilter({ a: 1 });

		assert.equal(mapPaths(filter, rename('b', 'c')), filter, 'nothing renamed');
		for (const renames of [[{ from: 'a', to: 'x' }, { from: 'a.b', to: 'y' }], [{ from: 'a.b', to: 'y' }, { from: 'a', to: 'x' }], [{ from: 'a', to: 'x' }, { from: 'a', to: 'y' }], [{ from: '', to: 'doc' }, { from: 'b', to: 'c' }], [{ from: 'a', to: '' }], [{ from: 'xs.$.a', to: 'xs.$.b' }], [{ from: 'a', to: 'c' }, { from: 'b', to: 'c.d' }]]) {
			assert.throws(() => mapPaths(filter, renames), refusedWith('TransformRefused'), JSON.stringify(renames));
		}
	});

	it('renames an array filter\'s field by the list it filters, and below a positional segment only', () => {
		const update = mapPaths(parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), rename('xs.k', 'xs.kind'));

		assert.deepEqual(update.form === 'operators' && serializeArrayFilters(update.arrayFilters), [{ 'e.kind': 1 }]);
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), rename('xs.v', 'xs.w.v'))), { $set: { 'xs.$[e].w.v': 1 } });
		for (const to of ['k', 'ys.k']) assert.throws(() => mapPaths(parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), rename('xs.k', to)), refusedWith('TransformRefused'), to);
	});

	it('renames what expressions read, $pull\'s conditions and a deferred clause\'s key', () => {
		assert.deepEqual(serialize(mapPaths(parseFilter({ $expr: { $gt: ['$a', '$$ROOT.b'] } }), rename('', 'doc'))), { $expr: { $gt: ['$doc.a', '$$ROOT.doc.b'] } });
		assert.deepEqual(serialize(mapPaths(parseProjection({ x: { $add: ['$a', 1] } }, { grammar: 'aggregation' }), rename('a', 'z'))), { x: { $add: ['$z', 1] } });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { lines: { qty: { $gt: 1 } } } }), rename('lines.qty', 'lines.amount'))), { $pull: { lines: { amount: { $gt: 1 } } } });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { lines: { qty: { $gt: 1 } } } }), rename('lines', 'items'))), { $pull: { items: { qty: { $gt: 1 } } } });
		assert.throws(() => mapPaths(parseUpdate({ $pull: { lines: { qty: 1 } } }), rename('lines.qty', 'qty')), refusedWith('TransformRefused'));

		const deferred = mapPaths(parseFilter({ 'customer.name': 'a' }, { defer: { match: pathMatcher(['customer']) } }), rename('customer', 'buyer'));

		assert.deepEqual(deferredParts(deferred).map(({ prefix, raw }) => [prefix.raw, raw]), [['buyer', { name: 'a' }]]);
	});

	it('applies the projection rules the parse applies', () => {
		assert.throws(() => mapPaths(parseProjection({ lines: { $elemMatch: { qty: 1 } } }), rename('lines', 'order.lines')), refusedWith('InvalidClause'));
		assert.throws(() => mapPaths(parseProjection({ 'a': 1, 'x.b': 1 }), rename('a', 'x.b')), refusedWith('PathConflict'));
		assert.throws(() => mapPaths(parseProjection({ a: '$x' }, { grammar: 'aggregation' }), rename('a', 'a.$b')), refusedWith('OperatorSegment'));
	});

	it('renames $pull\'s conditions below a positional path, and refuses two $sort keys landing on one', () => {
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { 'xs.$.items': { qty: 1 } } }), rename('xs.items.qty', 'xs.items.amount'))), { $pull: { 'xs.$.items': { amount: 1 } } });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { 'xs.$[e].items': { qty: 1 } } }, { arrayFilters: [{ 'e.k': 1 }] }), rename('xs', 'ys'))), { $pull: { 'ys.$[e].items': { qty: 1 } } });
		assert.throws(() => mapPaths(parseUpdate({ $push: { lines: { $each: [], $sort: { a: 1, b: 1 } } } }), rename('lines.b', 'lines.a')), refusedWith('PathConflict'));
	});

	it('passes through positional and index segments, keeping the list they name; digits no schema reads, both ways', () => {
		// A schema reading `xs`'s digits as indexes, `labels`'s as record keys.
		const resolve = (prefix: readonly string[], text: string) => ({ isDeclared: true, kind: /^\d+$/.test(text) ? (prefix[0] === 'labels' ? 'key' as const : 'index' as const) : 'field' as const });
		const byIndex = parseFilter({ 'xs.0.k': 1 }, { resolve });
		const unread = parseFilter({ 'xs.0.k': 1 });

		assert.deepEqual(serialize(mapPaths(byIndex, rename('xs.k', 'xs.q'))), { 'xs.0.q': 1 });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $set: { 'xs.0.k': 1 } }, { resolve }), rename('xs.k', 'xs.q'))), { $set: { 'xs.0.q': 1 } });
		assert.deepEqual(serialize(mapPaths(byIndex, rename('xs', 'zs'))), { 'zs.0.k': 1 });
		assert.deepEqual(serialize(mapPaths(unread, rename('xs', 'zs'))), { 'zs.0.k': 1 }, 'both readings agree');
		assert.deepEqual(serialize(mapPaths(parseFilter({ 'labels.07.k': 1 }, { resolve }), rename('labels.07', 'labels.08'))), { 'labels.08.k': 1 }, 'a record key, matched as written');
		assert.throws(() => mapPaths(byIndex, rename('xs.k', 'zs.k')), (error: unknown) => refusedWith('TransformRefused')(error) && /keeps the list 'xs'/.test((error as { detail: string }).detail), 'the error names the list it keeps');
		assert.throws(() => mapPaths(unread, rename('xs.k', 'xs.q')), refusedWith('TransformRefused'), 'an index renames it, a key would not');
		for (const tree of [byIndex, unread]) {
			assert.throws(() => mapPaths(tree, rename('xs.0', 'first')), refusedWith('TransformRefused'), 'a rename naming an index');
			assert.throws(() => mapPaths(tree, rename('ys', 'xs.0')), refusedWith('TransformRefused'), 'a rename to an index');
			assert.throws(() => mapPaths(parseFilter({ 'xs.0': { k: 1 } }, tree === byIndex ? { resolve } : {}), rename('xs.k', 'xs.q')), refusedWith('TransformRefused'), 'a key of a value at xs.0');
		}
	});

	it('refuses data moved onto a path that stays, and passes data moved within one', () => {
		const cases: [string, unknown, string, string][] = [
			['an object compared with meta', parseFilter({ meta: { a: 1 } }), 'note', 'meta.note'],
			['$meta read whole', parseFilter({ $expr: { $eq: ['$meta', '$other'] } }), 'note', 'meta.note'],
			['a $set of meta', parseUpdate({ $set: { meta: { a: 1 } } }), 'note', 'meta.note'],
			['a $getField of a', parseFilter({ $expr: { $eq: [{ $getField: 'a' }, 1] } }), 'x', 'a'],
			['$$this.k over $items', parseFilter({ $expr: { $anyElementTrue: { $map: { in: { $eq: ['$$this.k', 1] }, input: '$items' } } } }), 'k', 'items.k'],
			['a shown path', parseProjection({ meta: 1 }), 'note', 'meta.note'],
			['a filter on a', parseFilter({ a: 1 }), 'x', 'a'],
			['a filter on meta.a', parseFilter({ 'meta.a': 1 }), 'x', 'meta'],
			['a $set of a', parseUpdate({ $set: { a: 1 } }), 'x', 'a'],
			['an $unset of a', parseUpdate({ $unset: { a: '' } }), 'x', 'a'],
			['a $set of meta.a', parseUpdate({ $set: { 'meta.a': 1 } }), 'x', 'meta'],
			['a projection of a', parseProjection({ a: 1 }), 'x', 'a'],
			['a projection of meta.a', parseProjection({ 'meta.a': 1 }), 'x', 'meta'],
			['$expr reading $a', parseFilter({ $expr: { $eq: ['$a', 1] } }), 'x', 'a'],
			['$expr reading $meta.a', parseFilter({ $expr: { $eq: ['$meta.a', 1] } }), 'x', 'meta'],
			['an array filter on e.k', parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), 'xs.q', 'xs.k'],
			['a $pull on k', parseUpdate({ $pull: { items: { k: 1 } } }), 'items.q', 'items.k'],
			['an $elemMatch on k', parseFilter({ items: { $elemMatch: { k: 1 } } }), 'items.q', 'items.k']
		];

		for (const [name, tree, from, to] of cases) assert.throws(() => mapPaths(tree as ReturnType<typeof parseFilter>, rename(from, to)), refusedWith('TransformRefused'), name);
		assert.deepEqual(serialize(mapPaths(parseFilter({ 'meta.a': 1 }), [{ from: 'meta', to: 'old' }, { from: 'x', to: 'meta' }])), { 'old.a': 1 }, 'the path moved itself');
		assert.deepEqual(serialize(mapPaths(parseFilter({ lines: { $size: 2 } }), rename('lines.qty', 'lines.amount'))), { lines: { $size: 2 } }, 'moved within lines');
		assert.deepEqual(serialize(mapPaths(parseProjection({ meta: 1 }), rename('meta.a', 'meta.b'))), { meta: 1 }, 'moved within a shown path');
	});

	it('refuses data moved out of what the tree writes, shows or reads whole, and passes it beside a read of a field', () => {
		const cases: [string, unknown][] = [
			['a projection of meta', parseProjection({ meta: 1 })],
			['a projection hiding meta', parseProjection({ meta: 0 })],
			['an $unset of meta', parseUpdate({ $unset: { meta: '' } })],
			['a $set of meta', parseUpdate({ $set: { meta: 5 } })],
			['a $rename of meta', parseUpdate({ $rename: { meta: 'm2' } })],
			['$meta read whole', parseFilter({ $expr: { $eq: ['$meta', null] } })]
		];

		for (const [name, tree] of cases) assert.throws(() => mapPaths(tree as ReturnType<typeof parseFilter>, rename('meta.a', 'other.a')), refusedWith('TransformRefused'), name);
		for (const condition of [{ $exists: true }, { $size: 1 }, { $type: 'object' }]) {
			assert.deepEqual(serialize(mapPaths(parseFilter({ meta: condition }), rename('meta.a', 'other.a'))), { meta: condition }, JSON.stringify(condition));
		}
		assert.throws(() => mapPaths(parseFilter({ 'a': 1, 'x.b': 1 }), rename('a', 'x.b')), refusedWith('PathConflict'), 'two clauses on one key');
	});

	it('moves a deferred clause\'s key only whole, and nothing into it', () => {
		const filter = parseFilter({ 'customer.name': 'a' }, { defer: { match: pathMatcher(['customer']) } });

		assert.deepEqual(deferredParts(mapPaths(filter, rename('customer', 'buyer'))).map(({ prefix, raw }) => [prefix.raw, raw]), [['buyer', { name: 'a' }]]);
		for (const [from, to] of [['customer.name.first', 'first'], ['nick', 'customer.name'], ['nick', 'customer.name.nick']]) assert.throws(() => mapPaths(filter, rename(from!, to!)), refusedWith('TransformRefused'), `${from} to ${to}`);
	});

	it('shows exactly the renamed counterparts of what a projection showed, _id included', () => {
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: 1 }), rename('', 'doc'))), { '_id': 0, 'doc._id': 1, 'doc.a': 1 });
		assert.deepEqual(serialize(mapPaths(parseProjection({ _id: 0, a: 1 }), rename('', 'doc'))), { '_id': 0, 'doc.a': 1 });
		for (const raw of [{ a: 0 }, { _id: 0 }, {}]) assert.throws(() => mapPaths(parseProjection(raw), rename('', 'doc')), refusedWith('TransformRefused'), `an exclusion ${JSON.stringify(raw)} below a row prefix`);
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: 1 }), rename('_id.x', '_id.y'))), { a: 1 }, 'a move inside the _id it shows');
		assert.throws(() => mapPaths(parseProjection({ a: 1 }), rename('_id.x', 'y')), refusedWith('TransformRefused'), 'data leaving the _id it shows');
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: 1 }), rename('_id', 'legacyId'))), { _id: 0, a: 1, legacyId: 1 });
		assert.deepEqual(serialize(mapPaths(parseProjection({ _id: 0, a: 1 }), rename('_id', 'b'))), { _id: 0, a: 1 });
		assert.deepEqual(serialize(mapPaths(parseProjection({ _id: 0, a: 0 }), rename('_id', 'b'))), { _id: 0, a: 0, b: 0 });
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: 1, x: '$b' }, { grammar: 'aggregation' }), rename('', 'doc'))), { '_id': 0, 'doc._id': 1, 'doc.a': 1, 'doc.x': '$doc.b' }, 'a $project stage alike');
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: 1 }), rename('b', 'c'))), { a: 1 }, '_id untouched');
		assert.throws(() => mapPaths(parseProjection({ a: 1 }), rename('a', '_id')), refusedWith('TransformRefused'), 'data moved into the row\'s own _id');
	});

	it('reads a renamed path by the tree\'s schema, or by the one it is given', () => {
		const resolve = (_prefix: readonly string[], text: string) => ({ isDeclared: true, kind: /^\d+$/.test(text) ? 'key' as const : 'field' as const });
		const moved = mapPaths(parseFilter({ a: 1 }), rename('a', 'labels.07'), { resolve });
		const kinds = (tree: ReturnType<typeof parseFilter>) => (tree.clauses[0] as { path: FieldPath }).path.segments.map(({ kind }) => kind);

		assert.deepEqual(kinds(moved), ['field', 'key']);
		assert.throws(() => mapPaths(parseFilter({ a: 1 }), rename('a', 'labels.07')), refusedWith('TransformRefused'), 'digits no schema reads as a key');
		// The tree is read by the schema it moved into: a clause added later reads by it too.
		assert.deepEqual(kinds(replaceClauses(moved, () => true, () => parseFilter({ 'labels.08': 1 }).clauses[0]!)), ['field', 'key']);
	});
});

describe('mapPaths and the reads it can\'t rewrite', () => {
	type Tree = ReturnType<typeof parseFilter>;
	type Renames = { from: string, to: string }[];
	const expr = (expression: unknown, extra: Record<string, unknown> = {}) => parseFilter({ $expr: expression, ...extra }, { variables: ['x'] });
	const refuses = (name: string, tree: unknown, renames: Renames) => assert.throws(() => mapPaths(tree as Tree, renames), refusedWith('TransformRefused'), `${name}: ${JSON.stringify(renames)}`);
	const passes = (tree: unknown, renames: Renames) => serialize(mapPaths(tree as Tree, renames));

	it('follows plain references: prefix moves and renames, beside a list asked only its size', () => {
		assert.deepEqual(passes(expr({ $and: [{ $gt: ['$a', '$$ROOT.b'] }, { $eq: ['$$CURRENT.c', 1] }] }), rename('', 'doc')), { $expr: { $and: [{ $gt: ['$doc.a', '$$ROOT.doc.b'] }, { $eq: ['$$CURRENT.doc.c', 1] }] } } as never);
		assert.deepEqual(passes(expr({ $eq: ['$a', '$$x'] }, { a: 1 }), rename('a', 'b')), { $expr: { $eq: ['$b', '$$x'] }, b: 1 } as never, 'a variable bound outside reads no field of the row');

		const sized = expr({ $and: [{ $gt: [{ $size: '$items' }, 0] }, { $isArray: '$items' }, { $eq: [{ $type: '$items' }, 'array'] }] }, { 'items.a': 1 });

		assert.deepEqual(passes(sized, rename('items.a', 'items.b'))['items.b' as never], 1, 'a field below a list asked its size');
		assert.deepEqual(passes(sized, rename('items', 'xs')), { '$expr': { $and: [{ $gt: [{ $size: '$xs' }, 0] }, { $isArray: '$xs' }, { $eq: [{ $type: '$xs' }, 'array'] }] }, 'xs.a': 1 } as never, 'the list renamed');
	});

	it('refuses a rename below the base of a read relative to it, and passes one moving the base', () => {
		const cases: [string, unknown, string, string, unknown][] = [
			['$map\'s $$this.sku', { $anyElementTrue: { $map: { in: { $eq: ['$$this.sku', 'a'] }, input: '$lines' } } }, 'lines.sku', 'lines', { $anyElementTrue: { $map: { in: { $eq: ['$$this.sku', 'a'] }, input: '$moved' } } }],
			['$filter\'s $$i.k', { $gt: [{ $size: { $filter: { as: 'i', cond: { $eq: ['$$i.k', 1] }, input: '$items' } } }, 0] }, 'items.k', 'items', { $gt: [{ $size: { $filter: { as: 'i', cond: { $eq: ['$$i.k', 1] }, input: '$moved' } } }, 0] }],
			['the $let $$v.a', { $let: { in: { $eq: ['$$v.a', 1] }, vars: { v: '$doc' } } }, 'doc.a', 'doc', { $let: { in: { $eq: ['$$v.a', 1] }, vars: { v: '$moved' } } }],
			['$eq against $doc', { $eq: ['$doc', { a: 1 }] }, 'doc.a', 'doc', { $eq: ['$moved', { a: 1 }] }],
			['$eq against $a, a $literal', { $eq: ['$a', { $literal: { b: 1 } }] }, 'a.b', 'a', { $eq: ['$moved', { $literal: { b: 1 } }] }]
		];

		for (const [name, expression, below, base, renamed] of cases) {
			refuses(name, expr(expression), rename(below, 'elsewhere'));
			assert.deepEqual(passes(expr(expression), rename(base, 'moved')), { $expr: renamed } as never, name);
			assert.ok(passes(expr(expression, { z: 1 }), rename('z', 'w')), `${name}: a rename it doesn't read`);
		}
		assert.deepEqual(passes(expr({ $eq: ['$a', { $literal: { b: 1 } }] }), rename('', 'doc')), { $expr: { $eq: ['$doc.a', { $literal: { b: 1 } }] } } as never, 'the whole row prefixed');
		assert.deepEqual(passes(expr({ $eq: ['$doc', { a: 1 }] }), rename('', 'row')), { $expr: { $eq: ['$row.doc', { a: 1 }] } } as never);
	});

	it('refuses any rename where an expression reads what no path traces, and passes an empty list', () => {
		const shapes: [string, unknown][] = [
			['a $let alias of $$ROOT', { $let: { in: { $eq: ['$$r.a', 1] }, vars: { r: '$$ROOT' } } }],
			['a $map over $$this', { $anyElementTrue: { $map: { in: { $anyElementTrue: { $map: { as: 's', in: '$$s.x', input: '$$this.subs' } } }, input: '$items' } } }],
			['$reduce\'s $$value', { $gt: [{ $reduce: { in: { $add: ['$$value', '$$this.n'] }, initialValue: 0, input: '$xs' } }, 1] }],
			['an $arrayElemAt base', { $let: { in: { $eq: ['$$e.k', 1] }, vars: { e: { $arrayElemAt: ['$items', 0] } } } }],
			['$type of $$ROOT', { $eq: [{ $type: '$$ROOT' }, 'object'] }],
			['$type of $$CURRENT', { $eq: [{ $type: '$$CURRENT' }, 'object'] }],
			['$bsonSize of $$ROOT', { $gt: [{ $bsonSize: '$$ROOT' }, 1] }],
			['$objectToArray of the row', { $gt: [{ $size: { $objectToArray: '$$CURRENT' } }, 1] }],
			['$objectToArray of a path', { $gt: [{ $size: { $objectToArray: '$doc' } }, 1] }],
			['$getField of the row', { $eq: [{ $getField: 'a' }, 1] }],
			['$getField of an input', { $eq: [{ $getField: { field: 'a', input: '$doc' } }, 1] }],
			['$getField of a dotted name', { $eq: [{ $getField: 'a.b' }, 1] }],
			['$arrayToObject', { $eq: [{ $arrayToObject: '$pairs' }, null] }],
			['a script', { $function: { args: [], body: 'return true', lang: 'js' } }],
			['a rebound $$CURRENT', { $let: { in: '$a', vars: { CURRENT: '$doc' } } }],
			['an object written not compared', { $eq: [{ $mergeObjects: ['$doc', { a: 1 }] }, null] }],
			['$sortArray\'s sortBy', { $eq: [{ $first: { $sortArray: { input: '$xs', sortBy: { n: 1 } } } }, 1] }]
		];

		for (const [name, expression] of shapes) {
			const tree = expr(expression, { z: 1 });

			assert.equal(mapPaths(tree, []), tree, `${name}: an empty list, the same tree`);
			refuses(name, tree, rename('z', 'w'));
			refuses(name, tree, rename('', 'doc'));
		}
		for (const raw of [{ $where: 'this.a > 1', z: 1 }, { $jsonSchema: { required: ['a'] }, z: 1 }]) {
			const tree = parseFilter(raw);

			assert.equal(mapPaths(tree, []), tree, JSON.stringify(raw));
			refuses(JSON.stringify(raw), tree, rename('z', 'w'));
			refuses(JSON.stringify(raw), tree, rename('a', 'b'));
		}
		refuses('a pipeline', parseUpdate([{ $set: { a: 1 } }]), rename('a', 'b'));
	});

	it('reads the keys of a value the tree compares or stores relative to its path: renamed only with it', () => {
		const cases: [string, unknown, string, string][] = [
			['an equality object', parseFilter({ doc: { a: 1 } }), 'doc.a', 'doc'],
			['a $push of { sku }', parseUpdate({ $push: { items: { sku: 'a' } } }), 'items.sku', 'items'],
			['a $set of doc: { a }', parseUpdate({ $set: { doc: { a: 1 } } }), 'doc.a', 'doc'],
			['a $set below items.$[e]', parseUpdate({ $set: { 'items.$[e]': { sku: 'a' } } }, { arrayFilters: [{ 'e.k': 1 }] }), 'items.sku', 'items'],
			['an $elemMatch of { sub: { a } }', parseProjection({ arr: { $elemMatch: { sub: { a: 1 } } } }), 'arr.sub.a', 'arr'],
			['an $in of objects', parseFilter({ doc: { $in: [{ a: 1 }] } }), 'doc.a', 'doc'],
			['an array filter of { sku }', parseUpdate({ $set: { 'items.$[e].n': 1 } }, { arrayFilters: [{ e: { sku: 'x' } }] }), 'items.sku', 'items'],
			['an array filter of e.sub: { a }', parseUpdate({ $set: { 'items.$[e].n': 1 } }, { arrayFilters: [{ 'e.sub': { a: 1 } }] }), 'items.sub.a', 'items'],
			['an array filter\'s $in of objects', parseUpdate({ $set: { 'items.$[e].n': 1 } }, { arrayFilters: [{ e: { $in: [{ sku: 'x' }] } }] }), 'items.sku', 'items'],
			['a $pull of an $in of objects', parseUpdate({ $pull: { items: { $in: [{ sku: 'x' }] } } }), 'items.sku', 'items'],
			['a $pullAll of objects', parseUpdate({ $pullAll: { items: [{ sku: 'x' }] } }), 'items.sku', 'items'],
			['a dotted key under a renamed prefix', parseFilter({ doc: { 'a.b': 1 } }), 'doc.a', 'doc']
		];

		for (const [name, tree, below, base] of cases) {
			refuses(name, tree, rename(below, `${below}2`));
			assert.ok(passes(tree, rename(base, 'moved')), name);
			// A projection's $elemMatch may not sit below a field, so the whole row can't be prefixed there.
			if ((tree as { kind: string }).kind !== 'projection') assert.ok(passes(tree, rename('', 'row')), `${name}: the whole row`);
		}
		assert.deepEqual(passes(parseUpdate({ $set: { doc: { a: 1 } } }), rename('', 'doc')), { $set: { 'doc.doc': { a: 1 } } }, 'renamed with its base');

		const filtered = mapPaths(parseUpdate({ $set: { 'items.$[e].n': 1 } }, { arrayFilters: [{ e: { sku: 'x' } }] }), rename('', 'doc'));

		assert.deepEqual(filtered.form === 'operators' && serializeArrayFilters(filtered.arrayFilters), [{ e: { sku: 'x' } }], 'an array filter\'s value, renamed with its list');
	});

	it('reads a $getField of a plain name as that path, checkable but by name', () => {
		const filter = parseFilter({ $expr: { $eq: [{ $getField: 'a' }, 1] } });
		const found = filterReads(filter);

		assert.deepEqual(found.paths.map(({ raw }) => raw), ['a']);
		assert.equal(found.isUncheckable, false);
		assert.equal(found.isByName, true);
		assert.deepEqual(opaqueNodes(filter), []);
		assert.equal(filterReads(parseFilter({ $expr: { $eq: [{ $getField: 'a.b' }, 1] } })).isUncheckable, true, 'a dotted name, uncheckable');
	});
});

describe('update entries', () => {
	const update = parseUpdate({ $inc: { n: 1 }, $set: { 'a': 1, 'xs.$[e].v': 2 } }, { arrayFilters: [{ 'e.k': 1 }] });

	it('setEntry replaces or appends, refusing a conflict as the parse does', () => {
		assert.deepEqual(serialize(setEntry(update, { op: '$set', path: 'a', value: 5 })), { $inc: { n: 1 }, $set: { 'a': 5, 'xs.$[e].v': 2 } });
		assert.deepEqual(serialize(setEntry(update, { op: '$unset', path: 'b', value: '' })), { $inc: { n: 1 }, $set: { 'a': 1, 'xs.$[e].v': 2 }, $unset: { b: '' } });
		assert.throws(() => setEntry(update, { op: '$unset', path: 'a.b', value: '' }), refusedWith('PathConflict'));
		assert.throws(() => setEntry(update, { op: '$set', path: 'ys.$[f].v', value: 1 }), refusedWith('MissingArrayFilter'));
	});

	it('setEntry gives the same tree back for the entry already there, and holds an update\'s depth', () => {
		assert.equal(setEntry(update, { op: '$set', path: 'a', value: 1 }), update);
		assert.notEqual(setEntry(update, { op: '$set', path: 'a', value: 1.5 }), update);
		assert.deepEqual(serialize(setEntry(update, { op: '$set', path: 'deep', value: nested(196) })), { $inc: { n: 1 }, $set: { 'a': 1, 'deep': nested(196), 'xs.$[e].v': 2 } });
		assert.throws(() => setEntry(update, { op: '$set', path: 'deep', value: nested(197) }), refusedWith('NestingDepth'));
		assert.throws(() => setEntry(parseUpdate({ $set: { a: 1 } }, { upsert: true }), { op: '$set', path: 'deep', value: nested(180) }), refusedWith('NestingDepth'));
	});

	it('removeEntries drops emptied clauses and array filters no path uses, matching a $rename by either end', () => {
		const removed = removeEntries(update, pathMatcher(['xs'], { relation: 'within' }));

		assert.deepEqual(serialize(removed!), { $inc: { n: 1 }, $set: { a: 1 } });
		assert.deepEqual(removed!.form === 'operators' && removed!.arrayFilters, []);
		assert.deepEqual(serialize(removeEntries(update, entry => entry.op === '$inc')!), { $set: { 'a': 1, 'xs.$[e].v': 2 } });
		assert.deepEqual(serialize(removeEntries(parseUpdate({ $rename: { a: 'b' }, $set: { c: 1 } }), pathMatcher(['b']))!), { $set: { c: 1 } });
		assert.throws(() => removeEntries(update, pathMatcher(['a.b'], { relation: 'covers' })), refusedWith('InvalidClause'));
	});

	it('gives no update back for one it empties, and keeps an emptied pipeline', () => {
		assert.throws(() => parseUpdate({}), refusedWith('InvalidClause'));
		assert.equal(removeEntries(update, () => true), undefined);
		assert.equal(withoutOperator(update, ['$inc', '$set']), undefined);
		assert.deepEqual(serialize(withoutOperator(parseUpdate([{ $unset: 'b' }]), '$unset')!), []);
	});

	it('moveEntry moves an entry to another operator, refused where that operator refuses its value', () => {
		assert.deepEqual(serialize(moveEntry(update, { op: '$set', path: 'a' }, '$setOnInsert')), { $inc: { n: 1 }, $set: { 'xs.$[e].v': 2 }, $setOnInsert: { a: 1 } });
		assert.throws(() => moveEntry(parseUpdate({ $set: { a: 'x' } }), { op: '$set', path: 'a' }, '$inc'), refusedWith('InvalidOperand'));
		assert.throws(() => moveEntry(update, { op: '$set', path: 'zz' }, '$inc'), refusedWith('TransformRefused'));
		assert.throws(() => moveEntry(update, { op: '$set', path: 'a' }, '$rename'), refusedWith('TransformRefused'));
		assert.throws(() => moveEntry(parseUpdate({ $rename: { a: 'b' } }), { op: '$rename', path: 'a' }, '$set'), refusedWith('TransformRefused'));
	});

	it('withoutOperator drops an update\'s operators, a pipeline\'s stages, a filter\'s top-level operators', () => {
		assert.deepEqual(serialize(withoutOperator(update, '$set')!), { $inc: { n: 1 } });
		assert.deepEqual(serialize(withoutOperator(parseUpdate([{ $set: { a: 1 } }, { $unset: 'b' }]), '$unset')!), [{ $set: { a: 1 } }]);
		assert.deepEqual(serialize(withoutOperator(parseFilter({ $comment: 'x', $or: [{ $where: 'true' }, { a: 1 }] }), ['$comment', '$text'])), { $or: [{ $where: 'true' }, { a: 1 }] });
		assert.deepEqual(serialize(withoutOperator(parseFilter({ $and: [{ $where: 'true' }], a: 1 }), '$where')), { a: 1 });
		// The driver sends an undefined value as null (`ignoreUndefined` off): `$expr: undefined` is a clause.
		assert.deepEqual(serialize(withoutOperator(parseFilter({ $expr: undefined, a: 1 }), '$expr')), { a: 1 });
	});

	it('withoutOperator refuses an $or arm it empties: the filter would widen to every row', () => {
		assert.throws(() => withoutOperator(parseFilter({ $or: [{ $where: 'true' }, { a: 2 }], a: 1 }), '$where'), refusedWith('TransformRefused'));
	});
});

describe('the transforms read what they add as the tree was read', () => {
	it('keeps the variables a filter was parsed with', () => {
		const filter = parseFilter({ $comment: 'c', $expr: { $eq: ['$a', '$$x'] }, b: 1 }, { variables: ['x'] });
		const added = parseFilter({ $expr: { $eq: ['$b', '$$x'] } }, { variables: ['x'] }).clauses[0]!;

		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['b']), () => parseFilter({ c: 2 }).clauses[0]!)), { $comment: 'c', $expr: { $eq: ['$a', '$$x'] }, c: 2 } as never);
		assert.deepEqual(serialize(replaceClauses(parseFilter({ b: 1 }, { variables: ['x'] }), pathMatcher(['b']), () => added)), { $expr: { $eq: ['$b', '$$x'] } } as never);
		assert.ok(split(filter, clause => clause.kind === 'field').rest);
		assert.ok(flatten(filter));
		assert.ok(mapPaths(filter, rename('b', 'c')));
		assert.ok(withoutOperator(filter, '$comment'));
		assert.throws(() => replaceClauses(filter, pathMatcher(['b']), () => parseFilter({ $expr: { $eq: ['$b', '$$y'] } }, { variables: ['y'] }).clauses[0]!), refusedWith('UndefinedVariable'));
	});

	it('reads a tree made of others as they agree: their variables together, no schema where theirs differ', () => {
		const added = () => parseFilter({ $expr: { $eq: ['$c', '$$x'] } }, { variables: ['x'] }).clauses[0]!;

		for (const joined of [and(parseFilter({ a: 1 }), parseFilter({ b: 1 }, { variables: ['x'] })), and(parseFilter({ b: 1 }, { variables: ['x'] }), parseFilter({ a: 1 }))]) {
			assert.ok(replaceClauses(joined, pathMatcher(['a']), added), 'every variable either binds');
		}

		const schema = (_prefix: readonly string[], text: string) => ({ isDeclared: true, kind: /^\d+$/.test(text) ? 'key' as const : 'field' as const });
		const read = and(parseFilter({ a: 1 }, { resolve: schema }), parseFilter({ b: 1 }));
		const replaced = replaceClauses(read, pathMatcher(['a']), () => parseFilter({ 'labels.07': 1 }).clauses[0]!).clauses[0];

		assert.ok(replaced?.kind === 'logical');

		const inner = replaced.arms[0]!.clauses[0];

		assert.ok(inner?.kind === 'field');

		const kinds = inner.path.segments.map(({ kind }) => kind);

		assert.deepEqual(kinds, ['field', 'digits'], 'no one schema reads both');
	});
});

describe('the projection algebra', () => {
	const p = (raw: Record<string, unknown>) => parseProjection(raw);

	it('compares two specs at one path as mongod receives them: undefined as null, BSON values and dates by type and value', () => {
		// Beside a kept field, so each is an inclusion.
		const at = (match: Record<string, unknown>) => p({ items: { $elemMatch: match }, name: 1 });
		const id = '0123456789abcdef01234567';
		const pairs: [string, Record<string, unknown>, Record<string, unknown>, boolean][] = [
			['undefined against no key', { a: undefined }, {}, false],
			['undefined against null', { a: undefined }, { a: null }, true],
			['an ObjectId against its hex string', { a: bsonStandIn('ObjectId', id) }, { a: id }, false],
			['two ObjectIds alike', { a: bsonStandIn('ObjectId', id) }, { a: bsonStandIn('ObjectId', id) }, true],
			['two dates at one time', { a: new Date(0) }, { a: new Date(0) }, true],
			['two dates at two times', { a: new Date(0) }, { a: new Date(1) }, false],
			['a date against its ISO string', { a: new Date(0) }, { a: new Date(0).toISOString() }, false]
		];

		for (const [name, left, right, isSame] of pairs) {
			for (const [operation, run] of [['merge', mergeProjections], ['narrow', narrowProjection]] as const) {
				const first = at(left);

				if (isSame) assert.equal(run(first, at(right)), first, `${operation}: ${name}`);
				else assert.throws(() => run(first, at(right)), refusedWith('TransformRefused'), `${operation}: ${name}`);
			}
		}
	});

	it('merges: a union of keeping, an intersection of removing, $meta beating 1, _id shown by either', () => {
		assert.deepEqual(serialize(mergeProjections(p({ 'a': 1, 'b.c': 1 }), p({ _id: 0, b: 1 }))), { a: 1, b: 1 });
		assert.deepEqual(serialize(mergeProjections(p({ a: 1, score: 1 }), p({ a: 1, score: { $meta: 'textScore' } }))), { a: 1, score: { $meta: 'textScore' } });
		assert.deepEqual(serialize(mergeProjections(p({ a: 0, b: 0 }), p({ b: 0, c: 0 }))), { b: 0 });
		assert.deepEqual(serialize(mergeProjections(p({ a: 0, b: 0 }), p({ b: 1 }))), { a: 0 });
		assert.deepEqual(serialize(mergeProjections(p({ _id: 0, a: 1 }), p({ _id: 0, b: 1 }))), { _id: 0, a: 1, b: 1 });
		assert.deepEqual(serialize(mergeProjections(p({ lines: { $slice: 2 }, name: 1 }), p({ lines: 1 }))), { lines: 1, name: 1 });
		assert.throws(() => mergeProjections(p({ a: 0 }), p({ 'a.b': 1 })), refusedWith('TransformRefused'));
	});

	it('narrows: what both show, _id only where both show it, specs kept', () => {
		assert.deepEqual(serialize(narrowProjection(p({ 'a': 1, 'b.c': 1, 'd': 1 }), p({ b: 1, d: 1 }))), { 'b.c': 1, 'd': 1 });
		assert.deepEqual(serialize(narrowProjection(p({ b: 1 }), p({ 'b.c': 1, 'b.d': 1 }))), { 'b.c': 1, 'b.d': 1 });
		assert.deepEqual(serialize(narrowProjection(p({ a: 1, b: 1 }), p({ _id: 0, b: 1 }))), { _id: 0, b: 1 });
		assert.deepEqual(serialize(narrowProjection(p({ a: 0 }), p({ b: 0 }))), { a: 0, b: 0 });
		assert.deepEqual(serialize(narrowProjection(p({ a: 0 }), p({ a: 1, b: 1 }))), { b: 1 });
		assert.deepEqual(serialize(narrowProjection(p({ lines: 1 }), p({ lines: { $slice: 2 }, name: 1 }))), { _id: 1, lines: { $slice: 2 } });
		assert.deepEqual(serialize(narrowProjection(p({ a: 1 }), p({ b: 1 }))), { _id: 1 });
		assert.throws(() => narrowProjection(p({ _id: 0, a: 1 }), p({ b: 1 })), refusedWith('TransformRefused'));
		assert.throws(() => narrowProjection(parseProjection({ x: { $add: ['$secret', 1] } }, { grammar: 'aggregation' }), parseProjection({ x: 1 }, { grammar: 'aggregation' })), refusedWith('TransformRefused'));
	});

	it('removes: dropping kept paths, adding removed ones, _id hidden', () => {
		assert.deepEqual(serialize(removeFromProjection(p({ 'a': 1, 'b.c': 1, 'd': 1 }), ['b', '_id'])), { _id: 0, a: 1, d: 1 });
		assert.deepEqual(serialize(removeFromProjection(p({ a: 0 }), ['b.c'])), { 'a': 0, 'b.c': 0 });
		assert.throws(() => removeFromProjection(p({ b: 1, c: 1 }), ['b.x']), refusedWith('TransformRefused'));
		assert.deepEqual(serialize(removeFromProjection(p({ a: 1 }), ['a'])), { _id: 1 });
		assert.throws(() => removeFromProjection(p({ a: 1 }), ['a', '_id']), refusedWith('TransformRefused'));
	});

	it('keeps a field read inside a nested object at its whole path', () => {
		assert.deepEqual(serialize(mergeProjections(p({ a: { b: 1 } }), p({ c: 1 }))), { 'a.b': 1, 'c': 1 });
		assert.deepEqual(serialize(mergeProjections(p({ c: 1 }), p({ a: { b: 1, d: { e: 1 } } }))), { 'a.b': 1, 'a.d.e': 1, 'c': 1 });
		assert.deepEqual(serialize(narrowProjection(p({ a: 1, b: 1 }), p({ a: { b: 1 }, c: 1 }))), { 'a.b': 1 });
		assert.deepEqual(serialize(removeFromProjection(p({ a: { b: 1, d: 1 }, c: 1 }), ['c'])), { 'a.b': 1, 'a.d': 1 });
		assert.deepEqual(serialize(mergeProjections(p({ a: { lines: { $slice: 2 } }, b: 1 }), p({ c: 1 }))), { 'a.lines': { $slice: 2 }, 'b': 1, 'c': 1 });

		const stage = (raw: Parameters<typeof parseProjection>[0]) => parseProjection(raw, { grammar: 'aggregation' });

		assert.deepEqual(serialize(mergeProjections(stage({ a: { total: { $add: ['$x', 1] } } }), stage({ c: 1 }))), { 'a.total': { $add: ['$x', 1] }, 'c': 1 });
	});

	it('reads a NaN flag as keeping its field, as mongod does', () => {
		assert.equal(p({ secret: NaN }).mode, 'inclusion');
		assert.throws(() => p({ a: 0, secret: NaN }), refusedWith('InvalidClause'));
		assert.deepEqual(serialize(narrowProjection(p({ a: 1, secret: NaN }), p({ secret: 0 }))), { a: 1 });
		assert.deepEqual(serialize(removeFromProjection(p({ a: 1, secret: NaN }), ['secret'])), { a: 1 });
		assert.deepEqual(serialize(mergeProjections(p({ _id: NaN, a: 1 }), p({ _id: 0, b: 1 }))), { a: 1, b: 1 });
	});

	it('refuses to narrow a $meta that gives other fields\' values, and takes one that gives a score', () => {
		for (const keyword of ['geoNearPoint', 'indexKey', 'searchHighlights', 'sortKey'] as const) {
			assert.throws(() => narrowProjection(p({ a: { $meta: keyword }, b: 1 }), p({ secret: 0 })), refusedWith('TransformRefused'), keyword);
			assert.throws(() => narrowProjection(p({ a: { $meta: keyword }, b: 1 }), p({ a: 1, b: 1 })), refusedWith('TransformRefused'), keyword);
		}

		assert.deepEqual(serialize(narrowProjection(p({ a: { $meta: 'textScore' }, b: 1 }), p({ a: 1, c: 1 }))), { _id: 1, a: { $meta: 'textScore' } });
	});

	it('reads what each was bound where the two are parsed with variables', () => {
		const bound = parseProjection({ a: '$$v' }, { grammar: 'aggregation', variables: ['v'] });
		const merged = mergeProjections(bound, parseProjection({ c: 1 }, { grammar: 'aggregation' }));

		assert.deepEqual(serialize(merged), { a: '$$v', c: 1 });
		assert.deepEqual(serialize(removeFromProjection(merged, ['c'])), { a: '$$v' });
	});

	it('takes long paths in about the time their parse takes', () => {
		const deep = Array.from({ length: 16_000 }, () => 'a').join('.');
		const raw = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}.${deep}`, 1]));
		const tree = p(raw);
		const times = { parse: Infinity, transforms: Infinity };
		const time = (name: keyof typeof times, run: () => void) => {
			const started = performance.now();

			run();
			times[name] = Math.min(times[name], performance.now() - started);
		};

		for (let run = 0; run < 5; run++) {
			time('parse', () => p(raw));
			time('transforms', () => {
				narrowProjection(tree, p({ b: 1, c: { d: 1 } }));
				mergeProjections(tree, p({ b: 1 }));
				removeFromProjection(p({ b: 1 }), [`c.${deep}`]);
			});
		}

		// About as long where each path is walked once, over fifty times as long where each of its prefixes is.
		assert.ok(times.transforms / times.parse < 15, `${times.transforms} ms, the parse ${times.parse} ms`);
	});

	it('refuses specs mongod takes apart but not together', () => {
		assert.throws(() => mergeProjections(p({ 'a.$': 1 }), p({ 'b.$': 1 })), refusedWith('InvalidClause'));
		assert.throws(() => mergeProjections(p({ 'a.$': 1 }), p({ b: { $elemMatch: { x: 1 } }, c: 1 })), refusedWith('InvalidClause'));
		assert.throws(() => narrowProjection(p({ _id: 0, a: 1 }), p({ a: { $slice: 2 }, c: 1 })), refusedWith('TransformRefused'));
	});

	it('reads a positional a.$ as covering what lies below a', () => {
		assert.throws(() => parseProjection({ 'a.$': 1, 'a.b': 1 }), refusedWith('PathConflict'));
		// eslint-disable-next-line perfectionist/sort-objects -- The path below the array first.
		assert.throws(() => parseProjection({ 'a.b': 1, 'a.$': 1 }), refusedWith('PathConflict'));
		assert.deepEqual(serialize(narrowProjection(p({ a: 1 }), p({ 'a.$': 1 }))), { 'a.$': 1 });
		assert.deepEqual(serialize(narrowProjection(p({ 'a.$': 1, 'b': 1 }), p({ a: 1 }))), { 'a.$': 1 });
		assert.throws(() => narrowProjection(p({ 'a.b': 1 }), p({ 'a.$': 1 })), refusedWith('TransformRefused'));
		assert.throws(() => narrowProjection(p({ 'a.$': 1 }), p({ 'a.b': 1 })), refusedWith('TransformRefused'));
		assert.throws(() => removeFromProjection(p({ 'a.$': 1, 'b': 1 }), ['a.c']), refusedWith('TransformRefused'));
		assert.deepEqual(serialize(removeFromProjection(p({ 'a.$': 1, 'b': 1 }), ['a'])), { b: 1 });
		assert.throws(() => mergeProjections(p({ 'a.$': 1 }), p({ 'a.b': 0 })), refusedWith('TransformRefused'));
		assert.deepEqual(serialize(mergeProjections(p({ 'a.$': 1 }), p({ b: 0 }))), { b: 0 });
		assert.deepEqual(serialize(mergeProjections(p({ 'a.$': 1 }), p({ a: 1 }))), { a: 1 });
	});

	it('refuses an _id the algebra can\'t read whole', () => {
		assert.throws(() => mergeProjections(p({ '_id.x': 1 }), p({ a: 1 })), refusedWith('TransformRefused'));
		assert.throws(() => removeFromProjection(p({ a: 1 }), ['_id.x']), refusedWith('TransformRefused'));
		assert.throws(() => removeFromProjection(p({ a: 0 }), ['_id.x']), refusedWith('TransformRefused'));
		assert.deepEqual(serialize(removeFromProjection(p({ a: 1, b: 1 }), ['_id', '_id.x', 'b'])), { _id: 0, a: 1 });
		assert.deepEqual(serialize(removeFromProjection(p({ _id: 0, a: 0 }), ['_id.x', 'b'])), { _id: 0, a: 0, b: 0 });
	});

	it('builds a projection of paths', () => {
		assert.deepEqual(serialize(projectionOf(['a.b', 'a', 'c'])), { a: 1, c: 1 });
		assert.throws(() => projectionOf(['a.$', 'a.b']), refusedWith('PathConflict'));
		assert.throws(() => projectionOf(['a.$x'], { grammar: 'aggregation' }), refusedWith('OperatorSegment'));
	});
});
