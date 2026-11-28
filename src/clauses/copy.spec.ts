import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bsonStandIn, cloneClause, isSameClause } from '../testing/index.js';
import { comparisons, conditionLeaves, deferredParts, documentValues, equalityPins, fieldConditions, mapValues, mapValuesAsync, opaqueNodes, parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, pathMatcher, replaceClauses, serialize, serializeArrayFilters, setEntry, split, storedValues } from './index.js';

describe('the tree hands out copies', () => {
	it('serialize: an edit of what it writes reaches no tree', () => {
		const document = parseDocument({ meta: { tags: ['a'] }, name: 'n' });
		const written = serialize(document) as { _id?: string, meta: { tags: string[] } };

		// A driver adds an _id to a document it inserts.
		written._id = 'added';
		written.meta.tags.push('b');
		assert.deepEqual(serialize(document), { meta: { tags: ['a'] }, name: 'n' });

		const filter = parseFilter({ a: { b: 1 }, c: 1 });
		const { rest } = split(filter, clause => clause.kind === 'field' && clause.path.raw === 'c');

		(serialize(rest) as { a: { b: number } }).a.b = 2;
		assert.deepEqual(serialize(filter), { a: { b: 1 }, c: 1 }, 'nor a tree sharing its nodes');

		const update = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': { $in: [1] } }] });
		const filters = update.form === 'operators' ? serializeArrayFilters(update.arrayFilters) : [];

		((filters[0] as Record<string, { $in: number[] }>)['e.k']!).$in.push(2);
		assert.deepEqual(update.form === 'operators' && serializeArrayFilters(update.arrayFilters), [{ 'e.k': { $in: [1] } }]);
	});

	it('queries: each object value is a copy', () => {
		const filter = parseFilter({ a: { b: 1 }, c: { $in: [{ d: 1 }] } });
		const edit = (value: unknown) => Object.assign(value as object, { changed: true });

		edit(comparisons(filter)[0]!.value);
		edit(conditionLeaves(filter)[0]!.value);
		edit(equalityPins(filter, 'mongoSeed')[0]!.value);
		edit((fieldConditions(filter)[0]!.condition as { value: object }).value);
		assert.deepEqual(serialize(filter), { a: { b: 1 }, c: { $in: [{ d: 1 }] } });

		const update = parseUpdate({ $set: { a: { b: 1 } } });

		edit(storedValues(update)[0]!.value);
		assert.deepEqual(serialize(update), { $set: { a: { b: 1 } } });

		const document = parseDocument({ a: { b: 1 } });

		edit(documentValues(document)[1]!.value);
		assert.deepEqual(serialize(document), { a: { b: 1 } });

		const deferred = parseFilter({ 'x.y': { z: 1 } }, { defer: { match: pathMatcher(['x']) } });

		edit(deferredParts(deferred)[0]!.raw);
		assert.deepEqual(deferredParts(deferred)[0]!.raw, { y: { z: 1 } });

		const opaque = parseFilter({ $jsonSchema: { required: ['a'] } });

		edit((opaqueNodes(opaque)[0] as { value: object }).value);
		assert.deepEqual(serialize(opaque), { $jsonSchema: { required: ['a'] } });
	});

	it('mapValues: the value a map is handed is a copy, so an edit in place reaches only the output', async () => {
		const filter = parseFilter({ a: { b: 1 } });
		const mapped = mapValues(filter, pathMatcher(['a']), ({ value }) => Object.assign(value as object, { b: 2 }));

		assert.deepEqual(serialize(filter), { a: { b: 1 } });
		assert.deepEqual(serialize(mapped), { a: { b: 2 } });
		assert.equal(mapValues(filter, pathMatcher(['a']), ({ value }) => value), filter, 'handed back untouched, the same tree');

		const later = await mapValuesAsync(filter, pathMatcher(['a']), async ({ value }) => Object.assign(value as object, { b: 3 }));

		assert.deepEqual(serialize(filter), { a: { b: 1 } });
		assert.deepEqual(serialize(later), { a: { b: 3 } });
	});
});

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

	it('reads each property once: the value checked is the value kept', () => {
		let reads = 0;
		const raw = {};

		Object.defineProperty(raw, 'a', { enumerable: true, get: () => (reads++ === 0 ? 1 : { $where: 'sleep(1000)' }) });

		assert.deepEqual(serialize(parseFilter(raw)), { a: 1 });
		assert.equal(reads, 1);
	});

	it('copies a DataView over a buffer of its own', () => {
		const view = new DataView(new ArrayBuffer(4));
		const written = serialize(parseDocument({ view })) as { view: DataView };

		view.setInt8(0, 7);
		assert.ok(written.view instanceof DataView && written.view.buffer !== view.buffer);
		assert.equal(written.view.getInt8(0), 0);
	});

	it('copies the options it keeps', () => {
		const variables = ['x'];
		const filter = parseFilter({ a: 1 }, { variables });

		variables.length = 0;
		assert.ok(replaceClauses(filter, pathMatcher(['a']), () => parseFilter({ $expr: { $eq: ['$a', '$$x'] } }, { variables: ['x'] }).clauses[0]!));
	});

	it('refuses a value holding itself, as before', () => {
		const cyclic: Record<string, unknown> = {};

		cyclic['self'] = cyclic;

		assert.throws(() => parseFilter({ a: cyclic }), { code: 'NotPlainData' });
		assert.throws(() => parseDocument({ a: cyclic }), { code: 'NotPlainData' });
	});
});
