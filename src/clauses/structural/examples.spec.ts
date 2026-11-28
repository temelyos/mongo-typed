import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { flatten, mapPaths, mergeProjections, moveEntry, narrowProjection, parseFilter, parseProjection, parseUpdate, pathMatcher, projectionOf, removeEntries, removeFromProjection, replaceClauses, serialize, serializeArrayFilters, setEntry, split, withoutOperator } from '../index.js';

const refusedWith = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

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
});

describe('replaceClauses', () => {
	it('replaces, drops, and collapses an emptied arm as each logical operator reads it', () => {
		const filter = parseFilter({ $and: [{ a: 1 }, { b: 1 }], $or: [{ a: 2 }, { c: 1 }], d: 1 });

		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['a']), () => null)), { $and: [{ b: 1 }], d: 1 });
		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['d']), clause => ({ ...clause, condition: { kind: 'equals', value: 2 } }))), { $and: [{ a: 1 }, { b: 1 }], $or: [{ a: 2 }, { c: 1 }], d: 2 });
		assert.throws(() => replaceClauses(parseFilter({ $nor: [{ a: 1 }] }), pathMatcher(['a']), () => null), refusedWith('InvalidClause'));
		assert.throws(() => replaceClauses(parseFilter({ a: 1, b: 1 }), pathMatcher(['b']), () => parseFilter({ a: 2 }).clauses[0]!), refusedWith('PathConflict'));
	});

	it('reads a clause below $elemMatch by its path from the root', () => {
		const filter = parseFilter({ lines: { $elemMatch: { qty: 1, sku: 'a' } } });

		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['lines.qty']), () => null)), { lines: { $elemMatch: { sku: 'a' } } });
	});
});

describe('flatten', () => {
	it('lifts $and arms whose keys clash with nothing', () => {
		assert.deepEqual(serialize(flatten(parseFilter({ $and: [{ a: 1 }, { a: 2 }, { b: 1 }], c: 1 }))), { $and: [{ a: 2 }], a: 1, b: 1, c: 1 });
	});
});

describe('mapPaths', () => {
	it('moves a filter\'s, an update\'s and a projection\'s paths, refusing collisions', () => {
		// An array filter's field is read from its identifier: it stays.
		const prefix = (path: { raw: string }, site: { role: string }) => (site.role === 'arrayFilter' ? undefined : `doc.${path.raw}`);

		assert.deepEqual(serialize(mapPaths(parseFilter({ $or: [{ b: 1 }], a: 1 }), prefix)), { '$or': [{ 'doc.b': 1 }], 'doc.a': 1 });

		const update = mapPaths(parseUpdate({ $rename: { a: 'b' }, $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] }), prefix);

		assert.deepEqual(serialize(update), { $rename: { 'doc.a': 'doc.b' }, $set: { 'doc.xs.$[e].v': 1 } });
		assert.deepEqual(update.form === 'operators' && serializeArrayFilters(update.arrayFilters), [{ 'e.k': 1 }]);
		assert.deepEqual(serialize(mapPaths(parseProjection({ a: { b: 1, c: 1 } }), path => (path.raw === 'a.b' ? 'z' : undefined))), { 'a.c': 1, 'z': 1 });
		assert.throws(() => mapPaths(parseFilter({ a: 1, b: 1 }), () => 'c'), refusedWith('PathConflict'));
	});
});

describe('update entries', () => {
	const update = parseUpdate({ $inc: { n: 1 }, $set: { 'a': 1, 'xs.$[e].v': 2 } }, { arrayFilters: [{ 'e.k': 1 }] });

	it('setEntry replaces or appends, refusing a conflict as the parse does', () => {
		assert.deepEqual(serialize(setEntry(update, '$set', 'a', 5)), { $inc: { n: 1 }, $set: { 'a': 5, 'xs.$[e].v': 2 } });
		assert.deepEqual(serialize(setEntry(update, '$unset', 'b', '')), { $inc: { n: 1 }, $set: { 'a': 1, 'xs.$[e].v': 2 }, $unset: { b: '' } });
		assert.throws(() => setEntry(update, '$unset', 'a.b', ''), refusedWith('PathConflict'));
		assert.throws(() => setEntry(update, '$set', 'ys.$[f].v', 1), refusedWith('MissingArrayFilter'));
	});

	it('removeEntries drops emptied clauses and array filters no path uses', () => {
		const removed = removeEntries(update, pathMatcher(['xs'], { relation: 'within' }));

		assert.deepEqual(serialize(removed), { $inc: { n: 1 }, $set: { a: 1 } });
		assert.deepEqual(removed.form === 'operators' && removed.arrayFilters, []);
		assert.deepEqual(serialize(removeEntries(update, entry => entry.op === '$inc')), { $set: { 'a': 1, 'xs.$[e].v': 2 } });
	});

	it('moveEntry moves an entry to another operator, refused where that operator refuses its value', () => {
		assert.deepEqual(serialize(moveEntry(update, { op: '$set', path: 'a' }, '$setOnInsert')), { $inc: { n: 1 }, $set: { 'xs.$[e].v': 2 }, $setOnInsert: { a: 1 } });
		assert.throws(() => moveEntry(parseUpdate({ $set: { a: 'x' } }), { op: '$set', path: 'a' }, '$inc'), refusedWith('InvalidOperand'));
		assert.throws(() => moveEntry(update, { op: '$set', path: 'zz' }, '$inc'), refusedWith('InvalidClause'));
	});

	it('withoutOperator drops an update\'s operator, a pipeline\'s stage, a filter\'s top-level operator', () => {
		assert.deepEqual(serialize(withoutOperator(update, '$set')), { $inc: { n: 1 } });
		assert.deepEqual(serialize(withoutOperator(parseUpdate([{ $set: { a: 1 } }, { $unset: 'b' }]), '$unset')), [{ $set: { a: 1 } }]);
		assert.deepEqual(serialize(withoutOperator(parseFilter({ $comment: 'x', $or: [{ $where: 'true' }, { a: 1 }] }), '$comment')), { $or: [{ $where: 'true' }, { a: 1 }] });
		assert.deepEqual(serialize(withoutOperator(parseFilter({ $or: [{ $where: 'true' }, { a: 2 }], a: 1 }), '$where')), { a: 1 });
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
		assert.throws(() => mergeProjections(p({ a: 0 }), p({ 'a.b': 1 })), refusedWith('InvalidClause'));
	});

	it('narrows: what both show, _id only where both show it, specs kept', () => {
		assert.deepEqual(serialize(narrowProjection(p({ 'a': 1, 'b.c': 1, 'd': 1 }), p({ b: 1, d: 1 }))), { 'b.c': 1, 'd': 1 });
		assert.deepEqual(serialize(narrowProjection(p({ b: 1 }), p({ 'b.c': 1, 'b.d': 1 }))), { 'b.c': 1, 'b.d': 1 });
		assert.deepEqual(serialize(narrowProjection(p({ a: 1, b: 1 }), p({ _id: 0, b: 1 }))), { _id: 0, b: 1 });
		assert.deepEqual(serialize(narrowProjection(p({ a: 0 }), p({ b: 0 }))), { a: 0, b: 0 });
		assert.deepEqual(serialize(narrowProjection(p({ a: 0 }), p({ a: 1, b: 1 }))), { b: 1 });
		assert.deepEqual(serialize(narrowProjection(p({ lines: 1 }), p({ lines: { $slice: 2 }, name: 1 }))), { _id: 1, lines: { $slice: 2 } });
		assert.deepEqual(serialize(narrowProjection(p({ a: 1 }), p({ b: 1 }))), { _id: 1 });
		assert.throws(() => narrowProjection(p({ _id: 0, a: 1 }), p({ b: 1 })), refusedWith('InvalidClause'));
		assert.throws(() => narrowProjection(parseProjection({ x: { $add: ['$secret', 1] } }, { grammar: 'aggregation' }), parseProjection({ x: 1 }, { grammar: 'aggregation' })), refusedWith('InvalidClause'));
	});

	it('removes: dropping kept paths, adding removed ones, _id hidden', () => {
		assert.deepEqual(serialize(removeFromProjection(p({ 'a': 1, 'b.c': 1, 'd': 1 }), ['b', '_id'])), { _id: 0, a: 1, d: 1 });
		assert.deepEqual(serialize(removeFromProjection(p({ a: 0 }), ['b.c'])), { 'a': 0, 'b.c': 0 });
		assert.throws(() => removeFromProjection(p({ b: 1, c: 1 }), ['b.x']), refusedWith('InvalidClause'));
		assert.deepEqual(serialize(removeFromProjection(p({ a: 1 }), ['a'])), { _id: 1 });
		assert.throws(() => removeFromProjection(p({ a: 1 }), ['a', '_id']), refusedWith('InvalidClause'));
	});

	it('refuses an _id the algebra can\'t read whole', () => {
		assert.throws(() => mergeProjections(p({ '_id.x': 1 }), p({ a: 1 })), refusedWith('InvalidClause'));
	});

	it('builds a projection of paths', () => {
		assert.deepEqual(serialize(projectionOf(['a.b', 'a', 'c'])), { a: 1, c: 1 });
		assert.deepEqual(serialize(projectionOf({ a: 0 })), { a: 0 });
	});
});
