import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isSameClause } from '../../testing/index.js';

import { canonical, parseProjection, serialize } from '../index.js';

describe('parseProjection()', () => {
	it('serialises back exactly what it read', () => {
		for (const projection of [
			{ 'name': 1, 'owner.name': true, 'score': { $meta: 'textScore' } },
			{ _id: 0, secret: 0, tags: { $slice: [1, 2] } },
			{ lines: { $elemMatch: { qty: { $gt: 1 } } }, tags: { $elemMatch: { $gt: 1 } } },
			{ 'tags.$': 1, 'total': 1 },
			{ owner: { name: 1 }, total: { $add: ['$a', 1] } }
		]) {
			const tree = parseProjection(projection);

			assert.ok(isSameClause(serialize(tree), projection));
			assert.deepEqual(serialize(canonical(tree)), projection);
		}
	});

	it('reads its mode from the first field that decides it', () => {
		assert.equal(parseProjection({ _id: 0, name: 1 }).mode, 'inclusion');
		assert.equal(parseProjection({ _id: 1, secret: 0 }).mode, 'exclusion');
		assert.equal(parseProjection({ score: { $meta: 'textScore' } }).mode, 'exclusion');
	});

	it('refuses what MongoDB refuses', () => {
		assert.throws(() => parseProjection({ name: 1, secret: 0 }), { code: 'InvalidClause', message: 'Cannot do exclusion on field secret in inclusion projection' });
		assert.throws(() => parseProjection({ 'owner': 1, 'owner.name': 1 }), { code: 'PathConflict', message: 'Path collision at owner.name remaining portion name' });
		assert.throws(() => parseProjection({ 'a.$where': 1 }), { code: 'OperatorSegment' });
		assert.throws(() => parseProjection({ score: { $meta: 'bogus' } }), { code: 'InvalidOperand' });
		assert.throws(() => parseProjection(JSON.parse('{"__proto__": 1}')), { code: 'UnsafeKey' });
	});
});
