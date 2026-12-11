/** The fix round's behaviours, each pinned: what mongod 8.0.17 does, and the library's decisions beside it. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cloneClause, isSameClause } from '../testing/index.js';
import { and, canonical, documentValues, equalityPins, mapPaths, mapValues, or, parseDocument, parseExpression, parseFilter, parsePath, parseProjection, parseUpdate, pathMatcher, projectionOf, serialize, storedValues, valuesAt, withoutOperator } from './index.js';
import { assertDepth } from './shared/walk.js';

const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value);

describe('values a DBRef holds', () => {
	it('maps around a DBRef stored by an update or a document, which is a value of its own', () => {
		// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
		const ref = { $ref: 'users', $id: 'x' };

		assert.deepEqual(serialize(mapValues(parseUpdate({ $set: { owner: ref } }), pathMatcher(['owner.name']), () => 1)), { $set: { owner: ref } });
		assert.deepEqual(serialize(mapValues(parseDocument({ owner: ref }), pathMatcher(['owner.x']), () => 1)), { owner: ref });
		assert.deepEqual(serialize(mapValues(parseUpdate({ $set: { owner: ref } }), pathMatcher(['owner']), () => 'y')), { $set: { owner: 'y' } });
	});
});

describe('pipeline constants', () => {
	it('offers every constant a pipeline stores, and puts it back as a constant', () => {
		const pipeline = [
			{ $set: { list: ['a', 'b'], literal: { $literal: '$x' }, name: 'n' } },
			{ $project: { kept: 'k' } },
			{ $replaceWith: { $mergeObjects: ['$$ROOT', { seen: 's' }] } }
		];
		const sites: string[] = [];
		const mapped = mapValues(parseUpdate(pipeline), () => true, (site) => {
			sites.push(site.path.raw);
			return upper(site);
		});

		assert.deepEqual(sites, ['list', 'literal', 'name', 'kept', 'seen']);
		assert.deepEqual(serialize(mapped), [
			{ $set: { list: ['a', 'b'], literal: { $literal: '$X' }, name: 'N' } },
			{ $project: { kept: 'K' } },
			{ $replaceWith: { $mergeObjects: ['$$ROOT', { seen: 'S' }] } }
		]);
		assert.deepEqual(storedValues(parseUpdate(pipeline)).filter(({ kind }) => kind === 'given').map(({ path }) => path.raw), ['list', 'literal', 'name', 'kept', 'seen']);
	});

	it('offers a list of documents a pipeline stores, whole and by its documents\' leaves, as an update operator does', () => {
		for (const [update, expected] of [
			[[{ $set: { lines: [{ sku: 'a' }] } }], [{ $set: { lines: [{ sku: 'A' }] } }]],
			[[{ $replaceWith: { $mergeObjects: ['$$ROOT', { lines: [{ sku: 'a' }] }] } }], [{ $replaceWith: { $mergeObjects: ['$$ROOT', { lines: [{ sku: 'A' }] }] } }]],
			[[{ $set: { lines: { $mergeObjects: [{ sku: 'a' }, '$x'] } } }], [{ $set: { lines: { $mergeObjects: [{ sku: 'A' }, '$x'] } } }]]
		] as const) {
			const sites: string[] = [];
			const mapped = mapValues(parseUpdate(update), pathMatcher(['lines.sku']), (site) => {
				sites.push(site.path.raw);
				return upper(site);
			});

			assert.deepEqual(serialize(mapped), expected);
			assert.ok(sites.includes('lines.0.sku') || sites.includes('lines.sku'), JSON.stringify(sites));
		}

		const whole: unknown[] = [];

		mapValues(parseUpdate([{ $set: { lines: [{ sku: 'a' }] } }]), pathMatcher(['lines']), ({ value }) => {
			whole.push(value);
			return value;
		});
		assert.deepEqual(whole, [[{ sku: 'a' }]]);
		assert.deepEqual(serialize(mapValues(parseUpdate([{ $set: { lines: [{ sku: 'a' }] } }]), pathMatcher(['lines']), () => [{ sku: '$b' }])), [{ $set: { lines: { $literal: [{ sku: '$b' }] } } }]);
	});

	it('wraps a mapped value in $literal where it would read as an expression, in a pipeline and in $expr', () => {
		const update = mapValues(parseUpdate([{ $set: { a: 'x', b: 'y', c: 'z' } }]), () => true, ({ path }) => (path.raw === 'a' ? '$path' : path.raw === 'b' ? { $gt: 1 } : ['$p']));

		assert.deepEqual(serialize(update), [{ $set: { a: { $literal: '$path' }, b: { $literal: { $gt: 1 } }, c: { $literal: ['$p'] } } }]);
		parseUpdate(serialize(update));

		const filter = mapValues(parseFilter({ $expr: { $eq: ['$name', 'a'] } }), pathMatcher(['name']), () => '$other', { expr: true });

		assert.deepEqual(serialize(filter), { $expr: { $eq: ['$name', { $literal: '$other' }] } });
	});

	it('offers each item of a $literal list an $expr $in takes', () => {
		const offered: unknown[] = [];
		const filter = mapValues(parseFilter({ $expr: { $in: ['$name', { $literal: ['a', '$b'] }] } }), pathMatcher(['name']), (site) => {
			offered.push(site.value);
			return upper(site);
		}, { expr: true });

		assert.deepEqual(offered, ['a', '$b']);
		assert.deepEqual(serialize(filter), { $expr: { $in: ['$name', { $literal: ['A', '$B'] }] } });
	});
});

describe('and() and or()', () => {
	const near = parseFilter({ loc: { $near: { $geometry: { coordinates: [1, 2], type: 'Point' } } } });
	const text = parseFilter({ $text: { $search: 'x' } });
	const name = parseFilter({ name: 'a' });

	it('refuse what mongod\'s planner refuses, or serves only with indexes', () => {
		assert.throws(() => and(near, near), { message: 'Too many geoNear expressions' });
		assert.throws(() => and(text, text), { message: 'Too many text expressions' });
		assert.throws(() => and(text, near), { message: 'text and geoNear not allowed in same query' });
		assert.throws(() => or(near, name), { message: 'geo $near must be top-level expr' });
		assert.throws(() => or(text, name), { code: 'RefusedPlan' });
	});

	it('keep what mongod takes', () => {
		assert.deepEqual(serialize(and(near, name)), { $and: [serialize(near), serialize(name)] });
		assert.deepEqual(serialize(and(text, name)), { $and: [serialize(text), serialize(name)] });
	});

	it('read a $and or $or of one arm as that arm, as mongod does', () => {
		const point = { $geometry: { coordinates: [1, 2], type: 'Point' } };

		for (const filter of [{ $or: [{ loc: { $near: point } }] }, { $and: [{ $or: [{ loc: { $near: point } }] }] }, { $or: [{ $or: [{ $text: { $search: 'x' } }] }] }]) {
			assert.doesNotThrow(() => parseFilter(filter), JSON.stringify(filter));
		}
		assert.throws(() => parseFilter({ $or: [{ loc: { $near: point } }, { a: 1 }] }), { message: 'geo $near must be top-level expr' });
		assert.throws(() => parseFilter({ $nor: [{ loc: { $near: point } }] }), { message: 'geo $near must be top-level expr' });
		assert.doesNotThrow(() => or(parseFilter({ $or: [{ $text: { $search: 'x' } }] })));
	});
});

describe('upsert seeds', () => {
	const seeds = (filter: object) => equalityPins(parseFilter(filter), 'mongoSeed').map(({ path, value }) => [path.raw, value]);
	const long = (text: string) => Object.assign(Object.create(Object.defineProperty({ toString: () => text }, '_bsontype', { value: 'Long' })) as object, {});

	it('compares numbers by value whatever their width, keeping the first', () => {
		assert.deepEqual(seeds({ n: { $in: [1, long('1')] } }), [['n', 1]]);
		assert.deepEqual(seeds({ n: { $in: [0, -0] } }), [['n', 0]]);
		assert.throws(() => seeds({ $and: [{ n: 1 }, { n: long('1') }] }), { code: 'MatchedTwice' });
	});

	it('compares numbers exactly, never through a double, as mongod does', () => {
		const decimal = (text: string) => Object.assign(Object.create(Object.defineProperty({ toString: () => text }, '_bsontype', { value: 'Decimal128' })) as object, {});

		// mongod seeds nothing from each: the two are different numbers, though one double holds both.
		assert.deepEqual(seeds({ n: { $in: [long('9007199254740993'), 9_007_199_254_740_992] } }), []);
		assert.deepEqual(seeds({ n: { $in: [decimal('0.1'), 0.1] } }), []);
		assert.deepEqual(seeds({ $or: [{ n: decimal('9007199254740993') }, { n: long('9007199254740992') }] }), []);
		// And seeds one from numbers that are one.
		assert.deepEqual(seeds({ n: { $in: [decimal('1.0'), long('1'), 1] } }).length, 1);
		assert.deepEqual(seeds({ n: { $in: [decimal('0.5'), 0.5, decimal('5E-1')] } }).length, 1);
	});

	it('reads undefined as the null the driver sends, at any depth, as mongod seeds it', () => {
		const each: [object, unknown[][]][] = [
			[{ name: undefined }, [['name', null]]],
			[{ name: { $eq: undefined } }, [['name', null]]],
			[{ name: { $in: [undefined] } }, [['name', null]]],
			[{ name: { $in: [undefined, null] } }, [['name', null]]],
			[{ name: { $in: [undefined, undefined] } }, [['name', null]]],
			[{ name: { $in: [undefined, 'x'] } }, []],
			[{ name: { $all: [undefined] } }, [['name', null]]],
			[{ $and: [{ name: undefined }] }, [['name', null]]],
			[{ $or: [{ name: undefined }] }, [['name', null]]],
			[{ $or: [{ name: undefined }, { name: null }] }, [['name', null]]],
			[{ $or: [{ name: undefined }, { name: { $in: [null, undefined] } }] }, [['name', null]]],
			[{ 'a.b': undefined }, [['a.b', null]]],
			[{ a: { b: undefined } }, [['a', { b: null }]]],
			[{ a: { $eq: { b: undefined, c: 1 } } }, [['a', { b: null, c: 1 }]]],
			[{ a: [undefined, 1] }, [['a', [null, 1]]]],
			[{ a: { $in: [{ b: undefined }, { b: null }] } }, [['a', { b: null }]]],
			[{ a: { $in: [[undefined], [null]] } }, [['a', [null]]]],
			[{ $or: [{ a: { b: undefined } }, { a: { b: null } }] }, [['a', { b: null }]]],
			// A key holding undefined is sent; one left out is not.
			[{ a: { $in: [{ b: undefined }, {}] } }, []]
		];

		for (const [filter, expected] of each) assert.deepEqual(seeds(filter), expected, JSON.stringify(filter, (_, value: unknown) => value ?? 'undefined'));
		for (const filter of [{ $and: [{ name: undefined }, { name: null }] }, { name: { $all: [undefined, null] } }, { name: { $eq: undefined, $in: [null] } }]) {
			assert.throws(() => seeds(filter), { code: 'MatchedTwice' });
		}
	});

	it('refuses a $in of undefined and null beside another pin of its path, as mongod does', () => {
		for (const filter of [{ name: { $eq: null, $in: [undefined, null] } }, { name: { $all: [null], $in: [undefined, null] } }, { 'a': { $in: [undefined, null] }, 'a.b': 1 }]) {
			assert.throws(() => seeds(filter), { code: 'MatchedTwice' }, JSON.stringify(filter, (_, value: unknown) => value ?? 'undefined'));
		}
	});

	it('reads a DBRef\'s fields as bson writes them: a key holding undefined left out, a list\'s undefined a null', () => {
		const ref = (fields: object) => Object.assign(Object.create(Object.defineProperty({}, '_bsontype', { value: 'DBRef' })) as object, { collection: 'c', fields, oid: 1 });
		const first = ref({ x: undefined });

		assert.deepEqual(seeds({ a: { $in: [first, ref({ x: null })] } }), []);
		assert.deepEqual(seeds({ $or: [{ a: first }, { a: ref({ x: null }) }] }), []);
		assert.deepEqual(seeds({ a: { $in: [first, ref({})] } }), [['a', first]]);
		assert.equal(seeds({ a: { $in: [ref({ x: { y: undefined } }), ref({ x: {} })] } }).length, 1);
		assert.equal(seeds({ a: { $in: [ref({ x: [undefined] }), ref({ x: [null] })] } }).length, 1);
		// Its $id too: bson writes it in the same document.
		const id = (oid: object) => Object.assign(Object.create(Object.defineProperty({}, '_bsontype', { value: 'DBRef' })) as object, { collection: 'c', fields: {}, oid });

		assert.deepEqual(seeds({ a: { $in: [id({ k: undefined }), id({ k: null })] } }), []);
		assert.equal(seeds({ a: { $in: [id({ k: undefined }), id({})] } }).length, 1);
		// Kept as it is: sent, it is the DBRef mongod seeds.
		assert.equal(seeds({ a: first })[0]![1], first);
	});

	it('reads a Map as the document of its entries, as the driver sends it', () => {
		assert.deepEqual(seeds({ a: { $in: [new Map([['b', 1]]), new Map([['b', 1]])] } }), [['a', new Map([['b', 1]])]]);
		assert.deepEqual(seeds({ a: { $in: [new Map([['b', undefined]]), new Map([['b', null]])] } }), [['a', new Map([['b', null]])]]);
		assert.deepEqual(seeds({ a: { $in: [new Map([['b', undefined]]), { b: null }] } }), [['a', new Map([['b', null]])]]);
		// eslint-disable-next-line perfectionist/sort-maps -- One document's keys in two orders.
		assert.deepEqual(seeds({ a: { $in: [new Map([['b', 1], ['c', 2]]), new Map([['c', 2], ['b', 1]])] } }), []);
		// A key but a string the driver refuses: such a Map is the same as itself alone.
		assert.deepEqual(seeds({ a: { $in: [new Map([[1, 'x']]), { 1: 'x' }] } }), []);
	});

	it('seeds nothing from a BSONRegExp, as from a RegExp', () => {
		const regex = () => Object.assign(Object.create(Object.defineProperty({}, '_bsontype', { value: 'BSONRegExp' })) as object, { options: 'i', pattern: 'a' });

		for (const filter of [{ a: regex() }, { a: { $in: [regex()] } }, { a: { $all: [regex()] } }, { $or: [{ a: regex() }, { a: regex() }] }]) {
			assert.deepEqual(seeds(filter), [], JSON.stringify(filter));
		}
	});

	it('hands out the tree\'s own value where it holds no undefined, a copy where it does', () => {
		const shared = { b: undefined };
		const filter = parseFilter({ a: { b: 1, c: [2] }, d: { $in: [{ e: shared, f: shared }] } });
		const own = (filter.clauses[0] as { condition: { value: unknown } }).condition.value;
		const [a, d] = equalityPins(filter, 'mongoSeed');

		assert.equal(a!.value, own);
		assert.deepEqual(d!.value, { e: { b: null }, f: { b: null } });
		assert.equal((d!.value as { e: object }).e, (d!.value as { f: object }).f);
		assert.deepEqual(serialize(filter), { a: { b: 1, c: [2] }, d: { $in: [{ e: { b: undefined }, f: { b: undefined } }] } });
	});

	it('keeps a BSON value as it is, an undefined in a Code\'s scope too', () => {
		const code = Object.assign(Object.create(Object.defineProperty({}, '_bsontype', { value: 'Code' })) as object, { code: 'x', scope: { y: undefined } });

		assert.equal(seeds({ a: code })[0]![1], code);
	});

	it('leaves everyRow and topLevel as they were: an undefined pins nothing there', () => {
		const filter = parseFilter({ $and: [{ b: undefined }], a: undefined, c: { $eq: undefined }, d: null });

		for (const mode of ['everyRow', 'topLevel'] as const) assert.deepEqual(equalityPins(filter, mode).map(({ path, value }) => [path.raw, value]), [['d', null]]);
	});

	it('refuses $expr anywhere in an upsert\'s query, as mongod does', () => {
		for (const filter of [{ $expr: true, a: 1 }, { $or: [{ $expr: true }, { a: 2 }] }, { $nor: [{ $expr: true }] }]) {
			assert.throws(() => seeds(filter), { message: '$expr is not allowed in the query predicate for an upsert' }, JSON.stringify(filter));
		}
	});

	it('finds the first path pinned twice without comparing every pair', () => {
		const filter = Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`f${index}`, index]));
		assert.equal(seeds(filter).length, 20_000);
		assert.throws(() => seeds({ ...filter, $and: [{ f3: 3 }] }), { message: "cannot infer query fields to set, path 'f3' is matched twice" });
	});
});

describe('canonical()', () => {
	it('rebuilds $expr and element conditions', () => {
		const filter = parseFilter({ $expr: { $eq: ['$a', 1] }, a: { $elemMatch: { $eq: 5 } } });
		const rebuilt = canonical(filter);

		assert.deepEqual(serialize(rebuilt), { $expr: { $eq: ['$a', 1] }, a: { $elemMatch: { $eq: 5 } } });
		assert.notEqual(serialize(rebuilt), serialize(filter));
	});
});

describe('the nesting cap', () => {
	it('refuses a clause at the first depth mongod refuses, by grammar', () => {
		const objects = (depth: number) => {
			let deep: object = { a: 1 };

			for (let level = 1; level < depth; level++) deep = { a: deep };
			return deep;
		};
		const operators = (count: number) => {
			let deep: unknown = '$f';

			for (let level = 0; level < count; level++) deep = { $abs: deep };
			return deep;
		};

		for (const [parse, taken] of [
			[(depth: number) => parseDocument(objects(depth)), 180],
			[(depth: number) => parseFilter(objects(depth)), 200],
			[(depth: number) => parseProjection(objects(depth)), 200],
			[(depth: number) => parseUpdate({ $set: { a: objects(depth - 2) } }), 198],
			[(depth: number) => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ e: objects(depth - 1) }] }), 197],
			[(count: number) => parseExpression(operators(count)), 99],
			[(depth: number) => equalityPins(parseFilter({ a: objects(depth - 1) }), 'mongoSeed'), 180]
		] as const) {
			assert.doesNotThrow(() => parse(taken), String(taken));
			assert.throws(() => parse(taken + 1), { code: 'NestingDepth' }, String(taken + 1));
		}
	});

	it('walks a node shared many times over once', () => {
		let shared: object = { a: 1 };

		for (let level = 0; level < 60; level++) shared = { l: shared, r: shared };

		assert.doesNotThrow(() => assertDepth({ shared }, '', 'document'));
	});

	it('checks wide updates in one pass', () => {
		const set = Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`f${index}.v`, index]));

		assert.doesNotThrow(() => parseUpdate({ $set: set }));
		assert.throws(() => parseUpdate({ $set: { ...set, f19999: 1 } }), { message: 'Updating the path \'f19999\' would create a conflict at \'f19999\'' });
	});
});

describe('mapped filter values keep their meaning', () => {
	const toPattern = () => /x/;

	it('keeps a bare equality an equality when its value becomes a regular expression', () => {
		const mapped = serialize(mapValues(parseFilter({ a: 'x' }), pathMatcher(['a']), toPattern));

		assert.deepEqual(mapped, { a: { $eq: /x/ } });
		assert.deepEqual(serialize(mapValues(parseFilter({ a: { $eq: 'x' } }), pathMatcher(['a']), toPattern)), { a: { $eq: /x/ } });
	});

	it('refuses a regular expression where it would be a pattern or mongod refuses it', () => {
		for (const filter of [{ a: { $in: ['x'] } }, { a: { $nin: ['x'] } }, { a: { $all: ['x'] } }, { a: { $ne: 'x' } }, { a: { $gt: 'x' } }]) {
			assert.throws(() => mapValues(parseFilter(filter), pathMatcher(['a']), toPattern), { code: 'InvalidOperand' }, JSON.stringify(filter));
		}
	});

	it('keeps a pattern a pattern', () => {
		assert.deepEqual(serialize(mapValues(parseFilter({ a: { $in: [/x/] } }), pathMatcher(['a']), () => /y/)), { a: { $in: [/y/] } });
	});
});

describe('bound variables', () => {
	it('reads the variables a $lookup let binds, in an $expr and every expression', () => {
		const options = { variables: ['orderId', 'qty'] };

		assert.throws(() => parseFilter({ $expr: { $eq: ['$order', '$$orderId'] } }), { code: 'UndefinedVariable' });
		assert.doesNotThrow(() => parseFilter({ $expr: { $eq: ['$order', '$$orderId'] } }, options));
		assert.doesNotThrow(() => parseExpression({ $gt: ['$$qty', 1] }, options));
		assert.doesNotThrow(() => parseUpdate([{ $set: { total: '$$qty' } }], options));
		assert.doesNotThrow(() => parseProjection({ total: '$$qty' }, { ...options, grammar: 'aggregation' }));
		assert.throws(() => parseExpression({ $gt: ['$$other', 1] }, options), { code: 'UndefinedVariable' });
	});
});

describe('the number type alias', () => {
	it('is taken by $type and by $jsonSchema\'s bsonType, as mongod takes it', () => {
		for (const filter of [
			{ a: { $type: 'number' } },
			{ a: { $type: ['number', 2] } },
			{ a: { $not: { $type: 'number' } } },
			{ $jsonSchema: { bsonType: 'number' } },
			{ $jsonSchema: { properties: { a: { bsonType: ['number', 'string'] } } } }
		]) {
			assert.doesNotThrow(() => parseFilter(filter));
		}
	});

	it('is refused where mongod refuses it: the JSON type names beside it, and $currentDate', () => {
		assert.throws(() => parseFilter({ a: { $type: 'boolean' } }), { code: 'InvalidOperand' });
		assert.throws(() => parseFilter({ $jsonSchema: { bsonType: 'boolean' } }), { code: 'InvalidOperand' });
		assert.throws(() => parseFilter({ $jsonSchema: { bsonType: 'integer' } }), { code: 'InvalidOperand' });
		assert.throws(() => parseUpdate({ $currentDate: { a: { $type: 'number' } } }), { code: 'InvalidOperand' });
	});
});

describe('the last round\'s rules', () => {
	const nest = (depth: number) => {
		let deep: object = { a: 1 };

		for (let level = 1; level < depth; level++) deep = { a: deep };
		return deep;
	};

	it('takes any string as a pattern, leaving it to mongod; keeps the $options flag checks', () => {
		for (const pattern of ['(?#()a', 'Q(E', 'a # (', 'a)', '(']) assert.doesNotThrow(() => parseFilter({ a: { $regex: pattern } }), pattern);
		assert.throws(() => parseFilter({ a: { $options: 'q', $regex: 'a' } }), { code: 'InvalidOperand' });
	});

	it('reads a $text language by any case, and an empty one as the default', () => {
		for (const language of ['English', 'EN', '']) assert.doesNotThrow(() => parseFilter({ $text: { $language: language, $search: 'x' } }), language);
		assert.throws(() => parseFilter({ $text: { $language: 'Klingon', $search: 'x' } }), { code: 'InvalidOperand' });
	});

	it('refuses $not of a DBRef, and a DBRef in any expression, as mongod does', () => {
		const ref = Object.fromEntries([['$ref', 'c'], ['$id', 1]]);
		const refusal = { message: /^An object representing an expression must have exactly one field/ };

		assert.throws(() => parseFilter({ r: { $not: ref } }), { message: 'unknown operator: $ref' });
		assert.throws(() => parseExpression(ref), refusal);
		assert.throws(() => parseFilter({ $expr: { $eq: ['$r', ref] } }), refusal);
		assert.throws(() => parseUpdate([{ $replaceWith: { a: ref } }]), refusal);
		assert.throws(() => parseProjection({ a: { $mergeObjects: [ref] } }, { grammar: 'aggregation' }), refusal);
	});

	it('reads $jsonSchema and $bits* operands as mongod does', () => {
		const decimal = (text: string) => Object.assign(Object.create(Object.defineProperty({ toString: () => text }, '_bsontype', { value: 'Decimal128' })) as object, {});

		assert.doesNotThrow(() => parseFilter({ $jsonSchema: { multipleOf: Number.NaN } }));
		assert.throws(() => parseFilter({ $jsonSchema: { enum: [{ a: 1, b: 2 }, Object.fromEntries([['b', 2], ['a', 1]])] } }), { code: 'InvalidOperand' });
		// A Map is read as the document it is sent as, its keys in any order too.
		const map = (...entries: [unknown, unknown][]) => new Map(entries);

		for (const values of [[map(['a', 1], ['b', 2]), { a: 1, b: 2 }], [map(['a', 1], ['b', 2]), map(['b', 2], ['a', 1])], [{ x: map(['a', 1], ['b', 2]) }, { x: map(['b', 2], ['a', 1]) }], [map(['x', { a: 1, b: 2 }]), map(['x', Object.fromEntries([['b', 2], ['a', 1]])])]]) {
			assert.throws(() => parseFilter({ $jsonSchema: { enum: values } }), { code: 'InvalidOperand' });
		}
		assert.doesNotThrow(() => parseFilter({ $jsonSchema: { enum: [map(['a', 1]), { a: 2 }] } }));
		assert.doesNotThrow(() => parseFilter({ $jsonSchema: { enum: [map([1, 'x']), { 1: 'x' }] } }));
		assert.throws(() => parseFilter({ $jsonSchema: { dependencies: { a: ['b', 'b'] } } }), { code: 'InvalidOperand' });
		assert.throws(() => parseFilter({ $jsonSchema: { properties: { a: { encrypt: {}, type: 'string' } } } }), { code: 'InvalidOperand' });
		assert.doesNotThrow(() => parseFilter({ $jsonSchema: { patternProperties: { '(': {} } } }));
		assert.throws(() => parseFilter({ a: { $bitsAllSet: decimal('9223372036854775808') } }), { code: 'InvalidOperand' });
		assert.doesNotThrow(() => parseFilter({ a: { $bitsAllSet: decimal('9223372036854775807') } }));
	});

	it('holds each operator\'s upserted row to 180 levels, as mongod does', () => {
		const path = (count: number) => Array.from({ length: count }, () => 'a').join('.');
		const upsert = (update: unknown) => () => parseUpdate(update, { upsert: true });

		for (const [taken, refused] of [
			[{ $push: { a: nest(178) } }, { $push: { a: nest(179) } }],
			[{ $push: { a: { $each: [nest(178)] } } }, { $push: { a: { $each: [nest(179)] } } }],
			[{ $addToSet: { a: nest(178) } }, { $addToSet: { a: nest(179) } }],
			[{ $push: { [path(179)]: 1 } }, { $push: { [path(180)]: 1 } }],
			[{ $inc: { [path(180)]: 1 } }, { $inc: { [path(181)]: 1 } }],
			[{ $currentDate: { [path(180)]: true } }, { $currentDate: { [path(181)]: true } }],
			[{ $push: { [path(180)]: { $each: [] } } }, { $push: { [path(181)]: { $each: [] } } }],
			[{ $addToSet: { [path(180)]: { $each: [] } } }, { $addToSet: { [path(181)]: { $each: [] } } }]
		]) {
			assert.doesNotThrow(upsert(taken), JSON.stringify(taken).slice(0, 40));
			assert.throws(upsert(refused), { code: 'NestingDepth' }, JSON.stringify(refused).slice(0, 40));
		}

		// A pipeline's row is left to mongod: a later stage or arm may drop what an earlier one built.
		for (const pipeline of [
			[{ $set: { a: nest(180) } }, { $unset: 'a' }],
			[{ $set: { a: { $mergeObjects: [nest(180), { a: 1 }] } } }],
			[{ $replaceWith: { $literal: nest(181) } }, { $replaceWith: { b: 1 } }]
		]) {
			assert.doesNotThrow(upsert(pipeline), JSON.stringify(pipeline).slice(0, 40));
		}
		assert.throws(() => parseUpdate({ $rename: { a: path(256) } }), { message: 'Field paths cannot contain more than 255 \'.\'' });
	});

	it('holds an upsert\'s row to 180 levels, an update path to 255 segments, an expression to the depth it sits at', () => {
		assert.doesNotThrow(() => parseUpdate({ $set: { a: nest(179) } }, { upsert: true }));
		assert.throws(() => parseUpdate({ $set: { a: nest(180) } }, { upsert: true }), { code: 'NestingDepth' });
		assert.doesNotThrow(() => parseUpdate({ $set: { a: nest(180) } }));

		const path = (count: number) => Array.from({ length: count }, () => 'a').join('.');

		assert.doesNotThrow(() => parseUpdate({ $set: { [path(255)]: 1 } }));
		assert.throws(() => parseUpdate({ $set: { [path(256)]: 1 } }), { code: 'InvalidClause' });

		let operators: unknown = '$f';

		for (let level = 0; level < 90; level++) operators = { $abs: operators };
		assert.doesNotThrow(() => parseExpression(operators));
		assert.throws(() => parseExpression(operators, { outerDepth: 30 }), { code: 'NestingDepth' });
	});

	it('refuses the operands mongod refuses: $text and $where in array filters, $bits* past their widths, a $geometry without coordinates', () => {
		assert.throws(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ $where: 'true', e: 1 }] }), { code: 'InvalidClause' });
		assert.throws(() => parseFilter({ a: { $bitsAllSet: [2 ** 31] } }), { code: 'InvalidOperand' });
		assert.throws(() => parseFilter({ a: { $bitsAllSet: 2 ** 63 } }), { code: 'InvalidOperand' });
		assert.throws(() => parseFilter({ loc: { $geoIntersects: { $geometry: { type: 'Point' } } } }), { code: 'InvalidOperand' });
		assert.throws(() => parseFilter({ $jsonSchema: { required: ['a', 'a'] } }), { code: 'InvalidOperand' });
	});
});

describe('shared references', () => {
	it('parses a list shared down 18 levels in milliseconds, in every grammar, refusing none', () => {
		let shared: unknown = [1];

		for (let level = 0; level < 18; level++) shared = [shared, shared];

		const started = performance.now();

		parseFilter({ a: shared, b: { $in: [shared] } });
		parseUpdate({ $set: { a: shared } });
		parseDocument({ a: shared });
		assert.ok(performance.now() - started < 100, `took ${performance.now() - started}ms`);
	});

	it('reads a shared node as it reads a copy of it', () => {
		const line = { qty: 1, sku: 'a' };
		const shared = parseDocument({ lines: [line, line, { kit: [line] }] });
		const copied = parseDocument({ lines: [{ ...line }, { ...line }, { kit: [{ ...line }] }] });
		const sites = (tree: typeof shared) => documentValues(tree).map(({ path, value }) => [path.raw, value]);

		assert.deepEqual(sites(shared), sites(copied));
		assert.deepEqual(serialize(mapValues(shared, pathMatcher(['lines.sku', 'lines.kit.sku']), () => 'b')), serialize(mapValues(copied, pathMatcher(['lines.sku', 'lines.kit.sku']), () => 'b')));
	});
});

describe('empty containers at the document limit', () => {
	const empty = (depth: number, list = false) => {
		let value: unknown = list ? [] : {};

		for (let level = 1; level < depth; level++) value = list ? [value] : { a: value };
		return value;
	};
	const path = (count: number) => Array.from({ length: count }, () => 'a').join('.');

	it('counts an empty object or list as no level, as mongod does', () => {
		for (const list of [false, true]) {
			// The empty one at level 181 is taken, at 182 refused.
			assert.doesNotThrow(() => parseDocument({ a: empty(180, list) }));
			assert.throws(() => parseDocument({ a: empty(181, list) }), { code: 'NestingDepth' });
			assert.doesNotThrow(() => equalityPins(parseFilter({ a: empty(180, list) }), 'mongoSeed'));
			assert.throws(() => equalityPins(parseFilter({ a: empty(181, list) }), 'mongoSeed'), { code: 'NestingDepth' });
			assert.doesNotThrow(() => parseUpdate({ $set: { a: empty(180, list) } }, { upsert: true }));
			assert.throws(() => parseUpdate({ $set: { a: empty(181, list) } }, { upsert: true }), { code: 'NestingDepth' });
		}
		assert.doesNotThrow(() => parseUpdate({ $setOnInsert: { a: empty(180) } }, { upsert: true }));
		assert.throws(() => parseUpdate({ $setOnInsert: { a: empty(181) } }, { upsert: true }), { code: 'NestingDepth' });
		assert.doesNotThrow(() => parseUpdate({ $addToSet: { a: empty(179) } }, { upsert: true }));
		assert.throws(() => parseUpdate({ $addToSet: { a: empty(180) } }, { upsert: true }), { code: 'NestingDepth' });
		assert.doesNotThrow(() => parseUpdate({ $set: { [path(180)]: {} } }, { upsert: true }));
		assert.throws(() => parseUpdate({ $set: { [path(181)]: [] } }, { upsert: true }), { code: 'NestingDepth' });
		assert.doesNotThrow(() => parseUpdate({ $addToSet: { [path(179)]: {} } }, { upsert: true }));
		assert.throws(() => parseUpdate({ $addToSet: { [path(180)]: {} } }, { upsert: true }), { code: 'NestingDepth' });
	});
});

describe('sparse lists', () => {
	const huge = () => {
		const list: unknown[] = [];

		list.length = 2 ** 32 - 1;
		return list;
	};
	// eslint-disable-next-line no-sparse-arrays -- The hole is what's tested.
	const holed = () => [1, , 3];

	it('refuses a sparse list in every grammar at its first hole, in milliseconds', () => {
		const started = performance.now();

		for (const list of [huge(), holed(), Object.assign([1], { length: 2 ** 32 - 1 })]) {
			for (const parse of [
				() => parseFilter({ a: { $in: list } }),
				() => parseFilter({ a: list }),
				() => parseUpdate({ $set: { a: list } }),
				() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ e: { $in: list } }] }),
				() => parseUpdate([{ $set: { a: { $literal: list } } }]),
				() => parseProjection({ a: { $slice: list } }),
				() => parseExpression({ $concatArrays: list }),
				() => parseDocument({ a: list })
			]) {
				assert.throws(parse, { code: 'SparseArray' });
			}
		}
		assert.throws(() => mapValues(parseUpdate({ $set: { a: 1 } }), pathMatcher(['a']), () => huge()), { code: 'SparseArray' });
		assert.ok(performance.now() - started < 200, `took ${performance.now() - started}ms`);
	});
});

describe('a sparse list of array filters', () => {
	it('is refused at its first hole', () => {
		const filters: unknown[] = [{ e: 1 }];

		filters.length = 2 ** 32 - 1;
		assert.throws(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: filters }), { code: 'SparseArray' });
	});
});

describe('sparse lists in the helpers', () => {
	const huge = () => {
		const list: unknown[] = [];

		list.length = 2 ** 32 - 1;
		return list;
	};

	it('refuses or skips a sparse list by the indexes it owns, in milliseconds', () => {
		const started = performance.now();

		assert.throws(() => valuesAt(huge(), parsePath('a', 'update'), () => true), { code: 'SparseArray' });
		assert.throws(() => pathMatcher(huge() as string[]), { message: 'pathMatcher: expected paths to be a list without holes, found one at 0', name: 'TypeError' });
		assert.throws(() => parseExpression('$$x', { variables: huge() as string[] }), { message: 'parseExpression: expected variables to be a list without holes, found one at 0', name: 'TypeError' });
		assert.throws(() => mapPaths(parseFilter({ a: 1 }), huge() as never), { message: 'mapPaths: expected renames to be a list without holes, found one at 0', name: 'TypeError' });
		assert.equal(cloneClause(huge()).length, 2 ** 32 - 1);
		assert.ok(isSameClause(huge(), huge()));
		assert.ok(performance.now() - started < 200, `took ${performance.now() - started}ms`);
	});

	it('refuses a list option or argument that is no list with a TypeError naming it, never a ClauseError', () => {
		const filter = parseFilter({ a: 1 });
		const refused = (caller: string, name: string, kind: string) => ({ message: `${caller}: expected ${name} to be a list, got ${kind}`, name: 'TypeError' });

		for (const [given, kind] of [[{}, 'an object'], [{ 0: 'a', length: 1 }, 'an object'], ['ab', 'a string'], [1, 'a number'], [false, 'a boolean']] as const) {
			const options = { variables: given as never };

			for (const [caller, parse] of [
				['parseDocument', () => parseDocument({ a: 1 }, options)],
				['parseExpression', () => parseExpression('$$x', options)],
				['parseExpression', () => parseExpression(1, options)],
				['parseFilter', () => parseFilter({ a: 1 }, options)],
				['parseProjection', () => parseProjection({ a: 1 }, options)],
				['parseUpdate', () => parseUpdate({ $set: { a: 1 } }, options)],
				['parseUpdate', () => parseUpdate([{ $set: { a: 1 } }], options)]
			] as const) {
				assert.throws(parse, refused(caller, 'variables', kind), `${caller} ${JSON.stringify(given)}`);
			}
			assert.throws(() => pathMatcher(given as never), refused('pathMatcher', 'paths', kind));
			assert.throws(() => projectionOf(given as never), refused('projectionOf', 'paths', kind));
			assert.throws(() => mapPaths(filter, given as never), refused('mapPaths', 'renames', kind));
			if (typeof given !== 'string') assert.throws(() => withoutOperator(filter, given as never), { message: `withoutOperator: expected op to be a name or a list, got ${kind}`, name: 'TypeError' });
		}
		assert.throws(() => pathMatcher(null as never), refused('pathMatcher', 'paths', 'null'));
		assert.throws(() => projectionOf(null as never), refused('projectionOf', 'paths', 'null'));
		assert.throws(() => mapPaths(filter, null as never), refused('mapPaths', 'renames', 'null'));
		assert.equal(parseFilter({ a: 1 }, { variables: null as never }).kind, 'filter');
		// A programmer's mistake comes first: the option is read before the clause.
		assert.throws(() => parseFilter({ $bad: 1 }, { variables: 'x' as never }), refused('parseFilter', 'variables', 'a string'));
	});

	it('lets withoutOperator take what 3.0.0 took: null or undefined as none, any iterable of names, holes skipped', () => {
		const filter = () => parseFilter({ $comment: 'x', a: 1 });
		const holed: string[] = ['$comment'];

		holed[2] = '$where';

		for (const none of [null, undefined]) assert.deepEqual(serialize(withoutOperator(filter(), none as never)), { $comment: 'x', a: 1 });
		assert.deepEqual(serialize(withoutOperator(filter(), new Set(['$comment']) as never)), { a: 1 });
		assert.deepEqual(serialize(withoutOperator(filter(), holed)), { a: 1 });
	});

	it('reads a hole by the list\'s own indexes, not by what Array.prototype holds', () => {
		Object.defineProperty(Array.prototype, '1', { configurable: true, value: 'inherited', writable: true });
		try {
			// eslint-disable-next-line no-sparse-arrays -- The hole is what's tested.
			assert.throws(() => parseFilter({ a: { $in: [1, , 3] } }), { code: 'SparseArray' });
		} finally {
			delete (Array.prototype as unknown as Record<string, unknown>)['1'];
		}
	});
});
