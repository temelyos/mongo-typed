import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FieldPath, FilterClause } from '../index.js';

import { and, deferredParts, flatten, or, mapPaths, mergeProjections, moveEntry, narrowProjection, parseFilter, parseProjection, parseUpdate, pathMatcher, projectionOf, removeEntries, removeFromProjection, replaceClauses, serialize, serializeArrayFilters, setEntry, split, withoutOperator } from '../index.js';

const refusedWith = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

/** An object `levels` deep: `{ x: { x: … 1 } }`. */
function nested(levels: number): unknown {
	let value: unknown = 1;

	for (let level = 0; level < levels; level++) value = { x: value };

	return value;
}

/** A map moving `from`, and what lies below it, to `to`. */
function moving(from: string, to: string) {
	return (path: FieldPath) => (path.raw === from ? to : path.raw.startsWith(`${from}.`) ? `${to}${path.raw.slice(from.length)}` : undefined);
}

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
		assert.throws(() => replaceClauses(parseFilter({ a: 1, $text: { $search: 'x' } }), pathMatcher(['a']), () => parseFilter({ $text: { $search: 'y' } }).clauses[0]!), refusedWith('PathConflict'));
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
	it('moves a filter\'s, an update\'s and a projection\'s paths, each given from the root', () => {
		const seen: string[] = [];
		const prefix = (path: FieldPath) => {
			seen.push(path.raw);
			return `doc.${path.raw}`;
		};

		assert.deepEqual(serialize(mapPaths(parseFilter({ $or: [{ b: 1 }], a: 1, lines: { $elemMatch: { qty: 1 } } }), prefix)), { '$or': [{ 'doc.b': 1 }], 'doc.a': 1, 'doc.lines': { $elemMatch: { qty: 1 } } });
		assert.deepEqual(seen, ['b', 'a', 'lines', 'lines.qty']);

		seen.length = 0;

		const update = mapPaths(parseUpdate({ $rename: { a: 'b' }, $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), prefix);

		assert.deepEqual(serialize(update), { $rename: { 'doc.a': 'doc.b' }, $set: { 'doc.xs.$[e].v': 1 } });
		assert.deepEqual(update.form === 'operators' && serializeArrayFilters(update.arrayFilters), [{ 'e.k': 1 }]);
		assert.deepEqual(seen, ['a', 'b', 'xs.$[e].v', 'xs.$[e].k']);
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: { b: 1, c: 1 } }), path => (path.raw === 'a.b' ? 'z' : undefined))), { 'a.c': 1, 'z': 1 });
		assert.throws(() => mapPaths(parseFilter({ a: 1, b: 1 }), () => 'c'), refusedWith('PathConflict'));
	});

	it('moves an array filter\'s field by the list it filters', () => {
		const update = mapPaths(parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), path => (path.raw === 'xs.$[e].k' ? 'xs.$[e].kind' : undefined));

		assert.deepEqual(update.form === 'operators' && serializeArrayFilters(update.arrayFilters), [{ 'e.kind': 1 }]);
		assert.throws(() => mapPaths(parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), path => (path.raw === 'xs.$[e].k' ? 'xs.k' : undefined)), refusedWith('TransformRefused'));
	});

	it('moves what expressions read, $pull\'s conditions and a deferred clause\'s key', () => {
		assert.deepEqual(serialize(mapPaths(parseFilter({ $expr: { $gt: ['$a', '$$ROOT.b'] } }), path => `doc.${path.raw}`)), { $expr: { $gt: ['$doc.a', '$$ROOT.doc.b'] } });
		assert.deepEqual(serialize(mapPaths(parseProjection({ x: { $add: ['$a', 1] } }, { grammar: 'aggregation' }), moving('a', 'z'))), { x: { $add: ['$z', 1] } });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { lines: { qty: { $gt: 1 } } } }), moving('lines.qty', 'lines.amount'))), { $pull: { lines: { amount: { $gt: 1 } } } });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { lines: { qty: { $gt: 1 } } } }), moving('lines', 'items'))), { $pull: { items: { qty: { $gt: 1 } } } });
		assert.throws(() => mapPaths(parseUpdate({ $pull: { lines: { qty: 1 } } }), path => (path.raw === 'lines.qty' ? 'qty' : undefined)), refusedWith('TransformRefused'));

		const deferred = mapPaths(parseFilter({ 'customer.name': 'a' }, { defer: { match: pathMatcher(['customer']) } }), moving('customer', 'buyer'));

		assert.deepEqual(deferredParts(deferred).map(({ prefix, raw }) => [prefix.raw, raw]), [['buyer', { name: 'a' }]]);
	});

	it('refuses a tree that reads a field by name only, whatever moves', () => {
		for (const raw of [{ $where: 'this.a > 1', a: 1 }, { $jsonSchema: { required: ['a'] } }, { $expr: { $getField: 'a' } }, { $expr: { $function: { args: [], body: 'return 1', lang: 'js' } } }]) {
			assert.throws(() => mapPaths(parseFilter(raw), () => undefined), refusedWith('TransformRefused'), JSON.stringify(raw));
		}
		assert.throws(() => mapPaths(parseUpdate([{ $set: { a: 1 } }]), moving('a', 'b')), refusedWith('TransformRefused'));
	});

	it('refuses a move while an expression reads the row whole, and follows reads through a variable', () => {
		const filter = (expression: unknown) => parseFilter({ $expr: expression, a: 1 }, { variables: ['x'] });

		for (const expression of [{ $eq: [{ $type: '$$ROOT' }, 'object'] }, { $gt: [{ $size: { $objectToArray: '$$CURRENT' } }, 1] }, { $eq: [{ $let: { in: '$$doc', vars: { doc: '$$ROOT' } } }, {}] }]) {
			assert.throws(() => mapPaths(filter(expression), moving('a', 'b')), refusedWith('TransformRefused'), JSON.stringify(expression));
			assert.equal(mapPaths(filter(expression), () => undefined).kind, 'filter', 'nothing moved, nothing refused');
		}

		const overLines = parseFilter({ '$expr': { $anyElementTrue: { $map: { as: 'line', in: { $gt: ['$$line.qty', 1] }, input: '$lines' } } }, 'lines.qty': { $gt: 0 } });

		assert.deepEqual(serialize(mapPaths(overLines, moving('lines.qty', 'lines.amount'))), { '$expr': { $anyElementTrue: { $map: { as: 'line', in: { $gt: ['$$line.amount', 1] }, input: '$lines' } } }, 'lines.amount': { $gt: 0 } } as never);
		assert.deepEqual(serialize(mapPaths(filter({ $let: { in: { $eq: ['$$doc.a', 1] }, vars: { doc: '$$ROOT' } } }), moving('a', 'b'))), { $expr: { $let: { in: { $eq: ['$$doc.b', 1] }, vars: { doc: '$$ROOT' } } }, b: 1 } as never);
		assert.deepEqual(serialize(mapPaths(overLines, moving('lines', 'items'))), { '$expr': { $anyElementTrue: { $map: { as: 'line', in: { $gt: ['$$line.qty', 1] }, input: '$items' } } }, 'items.qty': { $gt: 0 } } as never);
		assert.deepEqual(serialize(mapPaths(filter({ $eq: ['$a', '$$x'] }), moving('a', 'b'))), { $expr: { $eq: ['$b', '$$x'] }, b: 1 } as never, 'a variable bound outside reads no field of the row');
	});

	it('applies the projection rules the parse applies', () => {
		assert.throws(() => mapPaths(parseProjection({ lines: { $elemMatch: { qty: 1 } } }), moving('lines', 'order.lines')), refusedWith('InvalidClause'));
		assert.throws(() => mapPaths(parseProjection({ _id: 0, a: 1 }), moving('_id', 'b')), refusedWith('InvalidClause'));
		assert.deepEqual(serialize(mapPaths(parseProjection({ _id: 0, a: 0 }), moving('_id', 'b'))), { b: 0, a: 0 });
		assert.throws(() => mapPaths(parseProjection({ a: 1, b: 1 }), moving('b', 'a.c')), refusedWith('PathConflict'));
		assert.throws(() => mapPaths(parseProjection({ a: '$x' }, { grammar: 'aggregation' }), moving('a', 'a.$b')), refusedWith('PipelineField'));
	});

	it('moves $pull\'s conditions below a positional path, and refuses two $sort keys landing on one', () => {
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { 'xs.$.items': { qty: 1 } } }), moving('xs.$.items.qty', 'xs.$.items.amount'))), { $pull: { 'xs.$.items': { amount: 1 } } });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { 'xs.$[e].items': { qty: 1 } } }, { arrayFilters: [{ 'e.k': 1 }] }), moving('xs', 'ys'))), { $pull: { 'ys.$[e].items': { qty: 1 } } });
		assert.throws(() => mapPaths(parseUpdate({ $push: { lines: { $each: [], $sort: { a: 1, b: 1 } } } }), path => (path.raw === 'lines.b' ? 'lines.a' : undefined)), refusedWith('PathConflict'));
	});

	it('reads a string a map returns by the tree\'s schema, or by the one it is given', () => {
		const resolve = (_prefix: readonly string[], text: string) => ({ isDeclared: true, kind: /^\d+$/.test(text) ? 'key' as const : 'field' as const });
		const moved = mapPaths(parseFilter({ a: 1 }), () => 'labels.07', { resolve });

		assert.deepEqual(moved.clauses[0]!.kind === 'field' && moved.clauses[0]!.path.segments.map(({ kind }) => kind), ['field', 'key']);
		assert.deepEqual(mapPaths(parseFilter({ a: 1 }), () => 'labels.07').clauses[0]!.kind === 'field' && (mapPaths(parseFilter({ a: 1 }), () => 'labels.07').clauses[0] as { path: FieldPath }).path.segments.map(({ kind }) => kind), ['field', 'digits']);
		// The tree is read by the schema it moved into: a clause added later reads by it too.
		assert.deepEqual((replaceClauses(moved, () => true, () => parseFilter({ 'labels.08': 1 }).clauses[0]!).clauses[0] as { path: FieldPath }).path.segments.map(({ kind }) => kind), ['field', 'key']);
	});
});

describe('mapPaths and the reads it can\'t rewrite', () => {
	const expr = (expression: unknown, extra: Record<string, unknown> = {}) => parseFilter({ $expr: expression, ...extra });
	const prefix = (path: FieldPath) => `doc.${path.raw}`;
	const overLines = expr({ $anyElementTrue: { $map: { in: { $eq: ['$$this.sku', 'a'] }, input: '$lines' } } });
	const byField = (from: string, to: string) => (path: FieldPath) => (path.field === from ? path.raw.replace(from.split('.').at(-1)!, to.split('.').at(-1)!) : undefined);
	const refuses = (cases: [string, unknown, (path: FieldPath) => string | undefined][]) => {
		for (const [name, tree, map] of cases) assert.throws(() => mapPaths(tree as ReturnType<typeof parseFilter>, map), refusedWith('TransformRefused'), name);
	};

	it('offers every key of a value the tree holds, and refuses one the map would move apart from its base', () => {
		refuses([
			['an equality object', parseFilter({ doc: { a: 1 } }), moving('doc.a', 'doc.b')],
			['an $eq of $doc in $expr', expr({ $eq: ['$doc', { a: 1 }] }), moving('doc.a', 'doc.b')],
			['a $push of { sku }', parseUpdate({ $push: { items: { sku: 'a' } } }), moving('items.sku', 'items.code')],
			['a $set of doc: { a }', parseUpdate({ $set: { doc: { a: 1 } } }), moving('doc.a', 'doc.b')],
			['a $set below items.$[e]', parseUpdate({ $set: { 'items.$[e]': { sku: 'a' } } }, { arrayFilters: [{ 'e.k': 1 }] }), byField('items.sku', 'items.code')],
			['an $elemMatch of { sub: { a } }', parseProjection({ arr: { $elemMatch: { sub: { a: 1 } } } }), moving('arr.sub.a', 'arr.sub.b')],
			['an $in of objects', parseFilter({ doc: { $in: [{ a: 1 }] } }), moving('doc.a', 'doc.b')],
			['a $sortArray sortBy', expr({ $eq: [{ $first: { $sortArray: { input: '$xs', sortBy: { n: 1 } } } }, 1] }), moving('xs.n', 'xs.m')]
		]);
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $set: { doc: { a: 1 } } }), prefix)), { $set: { 'doc.doc': { a: 1 } } }, 'a move with its base');
	});

	it('refuses a move a value computed from the row is read below, and only that one', () => {
		const elemAt = expr({ $let: { in: { $eq: ['$$e.k', 1] }, vars: { e: { $arrayElemAt: ['$items', 0] } } } }, { z: 1 });
		const ifNull = expr({ $let: { in: { $eq: ['$$d.a', 1] }, vars: { d: { $ifNull: ['$doc', {}] } } } }, { z: 1 });
		const filtered = expr({ $anyElementTrue: { $map: { in: '$$this.sku', input: { $filter: { cond: true, input: '$lines' } } } } }, { z: 1 });
		const reduced = expr({ $gt: [{ $reduce: { in: { $add: ['$$value.n', '$$this.n'] }, initialValue: '$start', input: '$xs' } }, 1] }, { z: 1 });

		refuses([
			['an $arrayElemAt base', elemAt, moving('items.k', 'items.j')],
			['an $ifNull base', ifNull, moving('doc.a', 'doc.b')],
			['a $filter base', filtered, moving('lines', 'items')],
			['$reduce\'s $$value over its initial value', reduced, moving('start.n', 'start.m')],
			['bare $$ROOT under a prefix map', expr({ $eq: [{ $type: '$$ROOT' }, 'object'] }, { a: 1 }), prefix],
			['a parent read whole by $expr', expr({ $eq: ['$doc', 1] }, { 'doc.a': 1 }), moving('doc.a', 'doc.b')]
		]);

		for (const [name, tree] of [['$arrayElemAt', elemAt], ['$ifNull', ifNull], ['$filter', filtered], ['$reduce', reduced]] as const) {
			assert.deepEqual(serialize(mapPaths(tree, moving('z', 'w'))).w, 1, `${name}: an unrelated move passes`);
		}
	});

	it('reads a list asked only its size, whether it is one, or its type, for no field below it', () => {
		const sized = expr({ $and: [{ $gt: [{ $size: '$items' }, 0] }, { $isArray: '$items' }, { $eq: [{ $type: '$items' }, 'array'] }] }, { 'items.a': 1 });

		assert.deepEqual(serialize(mapPaths(sized, moving('items.a', 'items.b')))['items.b' as never], 1);
	});

	it('follows reads through an element or an alias where the move keeps them in their base', () => {
		assert.deepEqual(serialize(mapPaths(overLines, moving('lines.sku', 'lines.code'))), { $expr: { $anyElementTrue: { $map: { in: { $eq: ['$$this.code', 'a'] }, input: '$lines' } } } } as never, 'an element\'s field');
		assert.deepEqual(serialize(mapPaths(expr({ $let: { in: { $eq: ['$$r.a', 1] }, vars: { r: '$$ROOT' } } }), prefix)), { $expr: { $let: { in: { $eq: ['$$r.doc.a', 1] }, vars: { r: '$$ROOT' } } } } as never, 'an alias of the row');
		assert.deepEqual(serialize(mapPaths(expr({ $let: { in: { $eq: ['$$x.a', 1] }, vars: { x: '$doc' } } }), moving('doc.a', 'doc.b'))), { $expr: { $let: { in: { $eq: ['$$x.b', 1] }, vars: { x: '$doc' } } } } as never, 'an alias of a path');

		const nested = expr({ $anyElementTrue: { $map: { in: { $anyElementTrue: { $map: { as: 's', in: '$$s.x', input: '$$this.subs' } } }, input: '$items' } } });

		assert.deepEqual(serialize(mapPaths(nested, moving('items.subs.x', 'items.subs.y'))), { $expr: { $anyElementTrue: { $map: { in: { $anyElementTrue: { $map: { as: 's', in: '$$s.y', input: '$$this.subs' } } }, input: '$items' } } } } as never, 'a nested $map, below its own base');
		assert.deepEqual(serialize(mapPaths(nested, moving('items.subs', 'items.parts'))), { $expr: { $anyElementTrue: { $map: { in: { $anyElementTrue: { $map: { as: 's', in: '$$s.x', input: '$$this.parts' } } }, input: '$items' } } } } as never, 'its base moved');
		refuses([
			['an element\'s field taken out of its list', overLines, moving('lines.sku', 'sku')],
			['an alias\'s field taken out of its path', expr({ $let: { in: { $eq: ['$$x.a', 1] }, vars: { x: '$doc' } } }), moving('doc.a', 'other.a')]
		]);
	});

	it('moves what it can follow', () => {
		assert.deepEqual(serialize(mapPaths(overLines, prefix)), { $expr: { $anyElementTrue: { $map: { in: { $eq: ['$$this.sku', 'a'] }, input: '$doc.lines' } } } } as never, 'a prefix move with the array');
		assert.deepEqual(serialize(mapPaths(overLines, moving('lines', 'items'))), { $expr: { $anyElementTrue: { $map: { in: { $eq: ['$$this.sku', 'a'] }, input: '$items' } } } } as never, 'the array renamed');
		assert.deepEqual(serialize(mapPaths(overLines, path => (path.raw === 'lines' ? 'items' : undefined))), { $expr: { $anyElementTrue: { $map: { in: { $eq: ['$$this.sku', 'a'] }, input: '$items' } } } } as never, 'the array alone renamed');
		assert.deepEqual(serialize(mapPaths(expr({ $eq: ['$$ROOT.a', 1] }, { b: 1 }), moving('b', 'c'))), { $expr: { $eq: ['$$ROOT.a', 1] }, c: 1 } as never, '$$ROOT.a beside an unrelated move');
		assert.ok(mapPaths(expr({ $let: { in: { $eq: ['$$x.k', 1] }, vars: { x: { k: 1 } } } }, { b: 1 }), moving('b', 'c')), 'a constant $let');
		assert.ok(mapPaths(expr({ $anyElementTrue: { $map: { in: '$$this.k', input: [{ k: 1 }] } } }, { b: 1 }), moving('b', 'c')), '$map over a literal');
		assert.ok(mapPaths(expr({ $let: { in: { $let: { in: { $eq: ['$$x.k', 1] }, vars: { x: { k: 1 } } } }, vars: { x: '$doc' } } }, { 'doc.k': 1 }), moving('doc.k', 'doc.j')), 'shadowed');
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
		assert.ok(mapPaths(filter, moving('b', 'c')));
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
		const kinds = (replaceClauses(read, pathMatcher(['a']), () => parseFilter({ 'labels.07': 1 }).clauses[0]!).clauses[0] as { arms: { clauses: { path: FieldPath }[] }[] }).arms[0]!.clauses[0]!.path.segments.map(({ kind }) => kind);

		assert.deepEqual(kinds, ['field', 'digits'], 'no one schema reads both');
	});
});

describe('the projection algebra', () => {
	const p = (raw: Record<string, unknown>) => parseProjection(raw);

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

	it('reads a positional a.$ as covering what lies below a', () => {
		assert.throws(() => parseProjection({ 'a.$': 1, 'a.b': 1 }), refusedWith('PathConflict'));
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
	});

	it('builds a projection of paths', () => {
		assert.deepEqual(serialize(projectionOf(['a.b', 'a', 'c'])), { a: 1, c: 1 });
	});
});
