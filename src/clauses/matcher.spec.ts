import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { comparisons, conditionLeaves, mapValues, parseFilter, parsePath, parseUpdate, pathMatcher, serialize, storedValues, valuesAt, writes } from './index.js';

describe('pathMatcher()', () => {
	it('matches field by field, positions and positional operators naming no field', () => {
		const matcher = pathMatcher(['lines.productId']);

		for (const raw of ['lines.productId', 'lines.0.productId', 'lines.$[e].productId', 'lines.$.productId']) {
			assert.equal(matcher.matches(parsePath(raw, 'update')), true, raw);
		}
		assert.equal(matcher.matches(parsePath('lines.qty', 'update')), false);
	});

	it('tries each digits segment both ways, on either side, past any number of them', () => {
		assert.equal(pathMatcher(['prices.2024']).matches(parsePath('prices.2024', 'filter')), true);
		// Without a schema 1999 may be a position, as 2024 may: both name prices. modelClauses' matcher reads them as keys.
		assert.equal(pathMatcher(['prices.2024']).matches(parsePath('prices.1999', 'filter')), true);
		assert.equal(pathMatcher(['a.1.b.c.d.e']).matches(parsePath('a.1.b.2.c.3.d.4.e.5', 'filter')), true);
		assert.equal(pathMatcher(['a.b']).matches(parsePath('a.c', 'filter')), false);
		assert.equal(pathMatcher(['a.1.b.c.d.e']).matches(parsePath('a.1.b.2.c.3.d.4.e', 'filter')), true);
	});

	it('reports and accepts the relation asked for', () => {
		const token = parsePath('token', 'filter');
		const below = parsePath('token.ciphertext', 'filter');

		assert.equal(pathMatcher(['token.ciphertext']).relation(token), 'covers');
		assert.equal(pathMatcher(['token']).relation(below), 'within');
		assert.equal(pathMatcher(['token']).relation(token), 'exact');
		assert.equal(pathMatcher(['token']).matches(below), false);
		assert.equal(pathMatcher(['token'], { relation: 'within' }).matches(below), true);
		assert.equal(pathMatcher(['token.ciphertext'], { relation: 'covers' }).matches(token), true);
		assert.equal(pathMatcher(['token.ciphertext'], { relation: 'within' }).matches(token), false);
		assert.equal(pathMatcher(['token.ciphertext'], { relation: 'overlaps' }).matches(token), true);
	});
});

describe('valuesAt(), and values expanded', () => {
	it('finds the values inside one stored or compared whole, a DBRef a value of its own', () => {
		const at = parsePath('owner', 'filter');
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		const value = { name: 'n', ref: { $ref: 'users', $id: 'x' }, tags: ['a'] };

		assert.deepEqual(valuesAt(value, at, () => true).map(({ path }) => path.raw), ['owner', 'owner.name', 'owner.ref', 'owner.tags', 'owner.tags.0']);
	});

	it('reaches a value below an encrypted field through an equality or a $set of its parent', () => {
		const encrypted = pathMatcher(['token.ciphertext']);

		assert.deepEqual(comparisons(parseFilter({ token: { ciphertext: 'x' } }), encrypted), []);
		assert.deepEqual(comparisons(parseFilter({ token: { ciphertext: 'x' } }), undefined, { expand: encrypted }).filter(({ compared }) => compared).map(({ path, value }) => [path.raw, value]), [['token.ciphertext', 'x']]);
		assert.deepEqual(storedValues(parseUpdate({ $set: { token: { ciphertext: 'x' } } }), { expand: encrypted }).map(({ path, storedAt }) => [path.raw, storedAt?.raw]), [['token', undefined], ['token.ciphertext', 'token']]);
		assert.deepEqual(storedValues(parseUpdate({ $push: { lines: { secret: 's' } } }), { expand: pathMatcher(['lines.secret']) }).map(({ path }) => path.raw), ['lines', 'lines.secret']);
	});
});

describe('conditionLeaves()', () => {
	it('gives every leaf with what it asks of the field, $regex and $not as patterns', () => {
		const leaves = conditionLeaves(parseFilter({ a: { $exists: true, $type: 'string' }, b: /x/, c: { $regex: '^a' }, d: { $not: /y/ }, e: { $in: [1, /z/] }, f: { $mod: [2, 0] }, g: { $geoWithin: { $box: [[0, 0], [1, 1]] } }, h: 1 }));

		assert.deepEqual(leaves.map(({ class: kind, op, path }) => [path.raw, op, kind]), [
			['a', '$exists', 'presence'],
			['a', '$type', 'presence'],
			['b', '$eq', 'pattern'],
			['c', '$regex', 'pattern'],
			['d', '$not', 'pattern'],
			['e', '$in', 'value'],
			['e', '$in', 'pattern'],
			['f', '$mod', 'pattern'],
			['g', '$geoWithin', 'opaque'],
			['h', '$eq', 'value']
		]);
		assert.deepEqual(conditionLeaves(parseFilter({ token: { $regex: '^a' } }), pathMatcher(['token'])).map(({ op }) => op), ['$regex']);
	});
});

describe('transforms and matcher relations', () => {
	it('map by exact and within matchers, and refuse covers and overlaps ones', () => {
		const update = parseUpdate({ $set: { token: { ciphertext: 'c' } } });

		assert.doesNotThrow(() => mapValues(update, pathMatcher(['token']), ({ value }) => value));
		assert.doesNotThrow(() => mapValues(update, pathMatcher(['token'], { relation: 'within' }), ({ value }) => value));

		for (const relation of ['covers', 'overlaps'] as const) {
			assert.throws(() => mapValues(update, pathMatcher(['token.ciphertext'], { relation }), ({ value }) => value), { code: 'InvalidClause' }, relation);
		}
	});

	it('match a whole-row write only by covers or overlaps', () => {
		const [write] = writes(parseUpdate([{ $replaceWith: { a: 1 } }]));

		assert.equal(write!.path.raw, '');
		assert.equal(pathMatcher(['a'], { relation: 'within' }).matches(write!.path), false);
		assert.equal(pathMatcher(['a'], { relation: 'covers' }).matches(write!.path), true);
	});
});

describe('a hand-written matcher', () => {
	it('needs no accepts, and a transform reads it as exact or within', () => {
		const update = parseUpdate({ $set: { token: 'x' } });
		const handWritten = { matches: (path: { raw: string }) => path.raw === 'token', paths: [], relation: () => undefined };

		assert.deepEqual(serialize(mapValues(update, handWritten, () => 'y')), { $set: { token: 'y' } });
	});
});
