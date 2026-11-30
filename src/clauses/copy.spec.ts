import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { bsonStandIn, cloneClause, isSameClause } from '../testing/index.js';
import { comparisons, conditionLeaves, deferredParts, documentValues, equalityPins, fieldConditions, mapValues, mapValuesAsync, opaqueNodes, parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, pathMatcher, replaceClauses, serialize, serializeArrayFilters, setEntry, split, storedValues } from './index.js';

describe('what the tree hands out', () => {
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

	it('queries and callbacks: the tree\'s own nodes and values, by identity, read-only', () => {
		const filter = parseFilter({ a: { b: 1 }, c: { $in: [{ d: 1 }] } });
		const [a] = filter.clauses as readonly { condition: { value?: unknown }, kind: string }[];

		assert.equal(comparisons(filter)[0]!.value, a!.condition.value);
		assert.equal(conditionLeaves(filter)[0]!.value, a!.condition.value);
		assert.equal(equalityPins(filter, 'mongoSeed')[0]!.value, a!.condition.value);
		assert.equal(fieldConditions(filter)[0]!.condition, a!.condition);
		assert.equal(split(filter, clause => clause === filter.clauses[0]).matched.clauses[0], filter.clauses[0], 'split hands its clauses over as they are');

		const update = parseUpdate({ $set: { a: { b: 1 } } });

		assert.equal(storedValues(update)[0]!.value, update.form === 'operators' && (update.clauses[0]!.entries[0] as { value: unknown }).value);

		const opaque = parseFilter({ $jsonSchema: { required: ['a'] } });

		assert.equal(opaqueNodes(opaque)[0], opaque.clauses[0]);

		const deferred = parseFilter({ 'x.y': { z: 1 } }, { defer: { match: pathMatcher(['x']) } });

		assert.deepEqual(deferredParts(deferred)[0]!.raw, { y: { z: 1 } });
		assert.ok(documentValues(parseDocument({ a: { b: 1 } })).length > 0);
	});

	it('mapValues: the value a map is handed is the tree\'s own, and what it returns is copied', async () => {
		const filter = parseFilter({ a: { b: 1 } });
		const own = (filter.clauses[0] as { condition: { value: unknown } }).condition.value;
		let handed: unknown;
		const given = { b: 2 };
		const mapped = mapValues(filter, pathMatcher(['a']), ({ value }) => {
			handed = value;
			return given;
		});

		given.b = 3;
		assert.equal(handed, own);
		assert.deepEqual(serialize(mapped), { a: { b: 2 } });
		assert.equal(mapValues(filter, pathMatcher(['a']), ({ value }) => value), filter, 'handed back as it is, the same tree');

		const later = await mapValuesAsync(filter, pathMatcher(['a']), async () => ({ b: 4 }));

		assert.deepEqual(serialize(filter), { a: { b: 1 } });
		assert.deepEqual(serialize(later), { a: { b: 4 } });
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
		const arrayFilters: Record<string, unknown>[] = [{ 'e.k': 1 }];
		const update = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters });

		arrayFilters[0]!['e.k'] = { $where: 'true' };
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

	it('copies dates and patterns, and keeps bytes and BSON values by identity', () => {
		const id = bsonStandIn('ObjectId', '0123456789abcdef01234567');
		const decimal = bsonStandIn('Decimal128', '1.0');
		const bytes = Buffer.from('hi');
		const view = new Uint8Array([1, 2]);
		const when = new Date(0);
		const pattern = /a/gi;
		const bare = Object.create(null) as Record<string, unknown>;
		const line = { qty: 1 };

		bare['k'] = 1;

		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		const raw = { bare, bytes, decimal, id, lines: [line, line], pattern, ref: { $ref: 'c', $id: 1 }, view, when };
		const document = parseDocument(raw);
		const written = serialize(document) as typeof raw;

		assert.ok(isSameClause(written, raw), 'written as given');
		assert.equal(written.id, id, 'a BSON value is kept: it is read whole and never written to');
		assert.equal(written.decimal, decimal);
		assert.notEqual(written.when, when);
		assert.notEqual(written.pattern, pattern);
		assert.ok(written.pattern instanceof RegExp && written.pattern.flags === 'gi');
		assert.equal(written.bytes, bytes, 'bytes are kept: the caller treats them as immutable');
		assert.equal(written.view, view);
		assert.equal(Object.getPrototypeOf(written.bare), null, 'an object keeps its prototype');
		assert.equal(written.lines[0], written.lines[1], 'a node shared stays shared');
		assert.notEqual(written.lines[0], line);

		when.setTime(1000);
		pattern.lastIndex = 5;

		assert.equal(written.when.getTime(), 0);
		assert.equal(written.pattern.lastIndex, 0);
	});

	it('reads each property once: the value checked is the value kept', () => {
		let reads = 0;
		const raw = {};

		Object.defineProperty(raw, 'a', { enumerable: true, get: () => (reads++ === 0 ? 1 : { $where: 'sleep(1000)' }) });

		assert.deepEqual(serialize(parseFilter(raw)), { a: 1 });
		assert.equal(reads, 1);
	});

	it('keeps a DataView and an ArrayBuffer by identity', () => {
		const view = new DataView(new ArrayBuffer(4));
		const buffer = new ArrayBuffer(2);
		const written = serialize(parseDocument({ buffer, view })) as { buffer: ArrayBuffer, view: DataView };

		assert.equal(written.view, view);
		assert.equal(written.buffer, buffer);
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

describe('a __proto__ key inside a value', () => {
	const proto = () => JSON.parse('{"__proto__": {"x": 1}, "constructor": {"prototype": 1}}') as object;
	const clauses: [string, () => object, (raw: object) => object, (tree: object) => unknown[]][] = [
		['$set', () => ({ $set: { a: proto() } }), raw => parseUpdate(raw), tree => storedValues(tree as never).map(({ value }) => value)],
		['$push and $each', () => ({ $push: { a: proto(), b: { $each: [proto()] } } }), raw => parseUpdate(raw), tree => storedValues(tree as never).map(({ value }) => value)],
		['$literal', () => [{ $set: { a: { $literal: proto() } } }], raw => parseUpdate(raw), tree => storedValues(tree as never).map(({ value }) => value)],
		['a document', () => ({ a: proto() }), raw => parseDocument(raw), tree => documentValues(tree as never).filter(({ path }) => path.raw === 'a').map(({ value }) => value)],
		['a filter', () => ({ a: proto(), b: { $eq: proto() }, c: { $in: [proto()] }, d: { $all: [proto()] }, e: { $ne: proto() } }), raw => parseFilter(raw), tree => comparisons(tree as never).map(({ value }) => value)]
	];

	it('stays an own key through every parse, serialize, transform, query and copy, and sets no prototype', () => {
		for (const [name, raw, parse, query] of clauses) {
			const given = raw();
			const tree = parse(given);
			const mapped = mapValues(tree as never, () => true, () => proto());

			assert.ok(isSameClause(serialize(tree as never), given), name);
			assert.ok(isSameClause(cloneClause(given), given), name);
			for (const value of query(tree)) assert.ok(isSameClause(value, proto()), name);
			for (const value of query(mapped)) assert.ok(isSameClause(value, proto()), name);
			assert.ok(isSameClause(serialize(parse(serialize(mapped as never) as object) as never), serialize(mapped as never)), name);
		}

		assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).filter(key => key === 'x' || key === 'prototype'), []);
		assert.equal(({} as { x?: unknown }).x, undefined);
	});
});
