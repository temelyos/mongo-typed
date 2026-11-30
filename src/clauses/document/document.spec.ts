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

	it('refuses an unsafe or $-prefixed field of the row, and a $-prefixed key in its _id', () => {
		assert.throws(() => parseDocument({ $set: 1 }), { code: 'OperatorSegment', path: '$set' });
		assert.throws(() => parseDocument({ $b: 1, a: 1 }), { code: 'OperatorSegment', path: '$b' });
		for (const key of ['__proto__', 'constructor', 'prototype']) assert.throws(() => parseDocument(JSON.parse(`{"${key}": 1}`)), { code: 'UnsafeKey', path: key });
		assert.throws(() => parseDocument({ _id: { $b: 1 } }), { code: 'OperatorSegment', path: '_id.$b' });
		assert.throws(() => parseDocument({ _id: { x: [{ $b: 1 }] } }), { code: 'OperatorSegment', path: '_id.x.0.$b' });
		assert.throws(() => mapValues(parseDocument({ _id: { x: 1 } }), pathMatcher(['_id.x']), () => ({ $b: 1 })), { code: 'OperatorSegment', path: '_id.x.$b' });
		assert.throws(() => parseDocument([]), { code: 'InvalidClause' });
	});

	it('keeps any key below the row\'s fields as data, own keys and prototypes as given', () => {
		const raw = JSON.parse('{"_id": {"constructor": 1, "r": {"$ref": "c", "$id": 1}}, "a": {"$set": 1, "__proto__": {"x": 1}, "constructor": "Acme", "prototype": [{"$b": 1}]}, "b": {"_id": {"$c": 1}}}');
		const document = parseDocument(raw);
		const written = serialize(document) as { a: object };

		assert.ok(isSameClause(written, raw));
		assert.ok(Object.hasOwn(written.a, '__proto__'));
		assert.equal(Object.getPrototypeOf(written.a), Object.prototype);
		assert.deepEqual(documentValues(document).map(({ path }) => path.raw), ['_id', '_id.constructor', '_id.r', 'a', 'a.$set', 'a.__proto__', 'a.__proto__.x', 'a.constructor', 'a.prototype', 'a.prototype.0', 'a.prototype.0.$b', 'b', 'b._id', 'b._id.$c']);
		assert.ok(isSameClause(serialize(canonical(document)), raw));

		const mapped = serialize(mapValues(document, path => path.raw === 'a.__proto__.x', () => JSON.parse('{"__proto__": {"y": 2}}'))) as { a: Record<string, Record<string, object>> };

		assert.ok(Object.hasOwn(mapped.a['__proto__']!['x']!, '__proto__'));
		assert.equal(Object.getPrototypeOf(mapped.a['__proto__']!['x']), Object.prototype);
		assert.equal(({} as { y?: unknown }).y, undefined);
	});

	it('maps values at matched paths, the same tree when none changes', () => {
		const item = parseDocument({ lines: [{ productId: 'p' }], name: 'n' });

		assert.deepEqual(serialize(mapValues(item, pathMatcher(['lines.productId']), () => 'P')), { lines: [{ productId: 'P' }], name: 'n' });
		assert.equal(mapValues(item, pathMatcher(['other']), () => 'x'), item);
	});
});
