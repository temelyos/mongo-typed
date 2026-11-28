import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bsonStandIn, cloneClause, isSameClause } from '../testing/index.js';
import { comparisons, mapValues, parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, pathMatcher, replaceClauses, serialize, serializeArrayFilters, setEntry } from './index.js';

describe('a parse copies its input', () => {
	it('so a filter changed after its parse changes nothing the tree writes', () => {
		const raw: Record<string, unknown> = { status: { $in: ['open'] }, total: { $gt: 1 } };
		const checked = cloneClause(raw);
		const filter = parseFilter(raw);

		(raw['status'] as { $in: string[] }).$in.push('$where');
		raw['total'] = { $where: 'sleep(1000)' };
		raw['extra'] = 1;

		assert.ok(isSameClause(serialize(filter), checked));
	});

	it('so array filters changed after the parse change nothing the update writes', () => {
		const arrayFilters = [{ 'e.k': 1 }];
		const update = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters });

		arrayFilters[0]!['e.k'] = { $where: 'true' } as never;
		arrayFilters.push({ 'f.k': 1 });

		assert.deepEqual(update.form === 'operators' && serializeArrayFilters(update.arrayFilters), [{ 'e.k': 1 }]);

		const own = [{ 'e.k': 1 }];
		const read = parseArrayFilters(own);

		own[0]!['e.k'] = 2;
		assert.deepEqual(serializeArrayFilters(read), [{ 'e.k': 1 }], 'parseArrayFilters reads its own copy');
	});

	it('so an equality value changed after the parse changes nothing the tree compares or writes', () => {
		const value = { city: 'Paris', tags: ['a'] };
		const filter = parseFilter({ address: value });

		value.city = 'Lyon';
		value.tags.push('$ne');

		assert.deepEqual(serialize(filter), { address: { city: 'Paris', tags: ['a'] } });
		assert.deepEqual(comparisons(filter).map(({ value: compared }) => compared), [{ city: 'Paris', tags: ['a'] }]);
	});

	it('in every grammar', () => {
		const set = { a: [1] };
		const update = parseUpdate({ $set: set });
		const projection = { a: 1 };
		const parsedProjection = parseProjection(projection);
		const expression = { $add: ['$a', 1] };
		const parsedExpression = parseExpression(expression);
		const document = { a: { b: 1 } };
		const parsedDocument = parseDocument(document);

		set.a.push(2);
		projection.a = 0;
		expression.$add.push('$b');
		document.a.b = 2;

		assert.deepEqual(serialize(update), { $set: { a: [1] } });
		assert.deepEqual(serialize(parsedProjection), { a: 1 });
		assert.deepEqual(serialize(parsedExpression), { $add: ['$a', 1] });
		assert.deepEqual(serialize(parsedDocument), { a: { b: 1 } });
		assert.deepEqual(serialize(parseUpdate([{ $set: { a: set } }])), [{ $set: { a: { a: [1, 2] } } }]);
	});

	it('and so does a transform, for a value it is handed', () => {
		const value = { x: 1 };
		const added = setEntry(parseUpdate({ $set: { a: 1 } }), { op: '$set', path: 'b', value });
		const mapped = mapValues(parseFilter({ a: 1 }), pathMatcher(['a']), () => value);
		const clause = parseFilter({ b: value }).clauses[0]!;
		const replaced = replaceClauses(parseFilter({ a: 1 }), pathMatcher(['a']), () => clause);

		value.x = 2;

		assert.deepEqual(serialize(added), { $set: { a: 1, b: { x: 1 } } });
		assert.deepEqual(serialize(mapped), { a: { x: 1 } });
		assert.deepEqual(serialize(replaced), { b: { x: 1 } });
	});

	it('copies BSON values faithfully: what a caller could change in place is copied, a class value kept', () => {
		const id = bsonStandIn('ObjectId', '0123456789abcdef01234567');
		const decimal = bsonStandIn('Decimal128', '1.0');
		const bytes = Buffer.from('hi');
		const view = new Uint8Array([1, 2]);
		const when = new Date(0);
		const pattern = /a/gi;
		const bare = Object.create(null) as Record<string, unknown>;
		const line = { qty: 1 };

		bare['k'] = 1;

		const raw = { bare, bytes, decimal, id, lines: [line, line], pattern, ref: { $ref: 'c', $id: 1 }, view, when };
		const document = parseDocument(raw);
		const written = serialize(document) as typeof raw;

		assert.ok(isSameClause(written, raw), 'written as given');
		assert.equal(written.id, id, 'a BSON value is kept: it is read whole and never written to');
		assert.equal(written.decimal, decimal);
		assert.notEqual(written.when, when);
		assert.notEqual(written.pattern, pattern);
		assert.ok(written.pattern instanceof RegExp && written.pattern.flags === 'gi');
		assert.ok(Buffer.isBuffer(written.bytes) && written.bytes !== bytes);
		assert.ok(written.view instanceof Uint8Array && written.view !== view);
		assert.equal(Object.getPrototypeOf(written.bare), null, 'an object keeps its prototype');
		assert.equal(written.lines[0], written.lines[1], 'a node shared stays shared');
		assert.notEqual(written.lines[0], line);

		when.setTime(1000);
		bytes[0] = 0;
		view[0] = 9;
		pattern.lastIndex = 5;

		assert.equal(written.when.getTime(), 0);
		assert.equal(written.bytes.toString(), 'hi');
		assert.equal(written.view[0], 1);
		assert.equal(written.pattern.lastIndex, 0);
	});

	it('refuses a value holding itself, as before', () => {
		const cyclic: Record<string, unknown> = {};

		cyclic['self'] = cyclic;

		assert.throws(() => parseFilter({ a: cyclic }), { code: 'NotPlainData' });
		assert.throws(() => parseDocument({ a: cyclic }), { code: 'NotPlainData' });
	});
});
