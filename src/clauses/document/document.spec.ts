import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isSameClause } from '../../testing/index.js';

import { canonical, documentValues, mapValues, parseDocument, pathMatcher, serialize } from '../index.js';

describe('parseDocument()', () => {
	it('serialises back exactly what it read', () => {
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		const item = { _id: 'x', lines: [{ productId: 'p', qty: 1 }], meta: { at: new Date(0) }, ref: { $ref: 'users', $id: 'u' } };

		assert.ok(isSameClause(serialize(parseDocument(item)), item));
		assert.deepEqual(serialize(canonical(parseDocument(item))), item);
	});

	it('names every value at every path', () => {
		assert.deepEqual(documentValues(parseDocument({ lines: [{ qty: 1 }], name: 'n' })).map(({ path }) => path.raw), ['lines', 'lines.0', 'lines.0.qty', 'name']);
	});

	it('refuses unsafe and $-prefixed keys at any depth', () => {
		assert.throws(() => parseDocument({ a: [{ $set: 1 }] }), { code: 'OperatorSegment' });
		assert.throws(() => parseDocument(JSON.parse('{"a": {"__proto__": 1}}')), { code: 'UnsafeKey' });
		assert.throws(() => parseDocument([]), { code: 'InvalidClause' });
	});

	it('maps values at matched paths, the same tree when none changes', () => {
		const item = parseDocument({ lines: [{ productId: 'p' }], name: 'n' });

		assert.deepEqual(serialize(mapValues(item, pathMatcher(['lines.productId']), () => 'P')), { lines: [{ productId: 'P' }], name: 'n' });
		assert.equal(mapValues(item, pathMatcher(['other']), () => 'x'), item);
	});
});
