import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ClauseErrorCode } from '../errors.js';
import type { ValueSite } from '../sites.js';

import { arbExpression, cloneClause, isSameClause } from '../../testing/index.js';
import { and, canonical, comparisons, equalityPins, fieldConditions, filterReads, isFilterTree, mapPaths, mapValues, opaqueNodes, or, parseFilter, parseUpdate, pathMatcher, pinnedId, serialize } from '../index.js';
import { isPlainObject } from '../shared/objects.js';
import { serializeFilter } from './serialize.js';

function refuses(filter: unknown, code: ClauseErrorCode): void {
	assert.throws(() => parseFilter(filter), { code }, JSON.stringify(filter));
}

const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value);

describe('parseFilter()', () => {
	it('serialises back exactly what it read, key order included', () => {
		for (const filter of [
			{ name: 'a', owner: { _id: 'o', name: 'n' } },
			{ '$or': [{ name: { $ne: 'x' } }, { tags: { $all: [{ $elemMatch: { $eq: 'a' } }, { $elemMatch: { $gt: 1 } }] } }], 'shifts.startAt': { $gte: 1, $lt: 2 } },
			{ shifts: { $elemMatch: { $or: [{ owner: 'u' }], startAt: { $not: { $gt: 1 } } } } },
			{ $comment: 'c', $expr: { $and: [{ $eq: ['$name', 'a'] }, { $gt: [{ $size: '$tags' }, 1] }] } },
			{ loc: { $near: { $geometry: { coordinates: [1, 2], type: 'Point' }, $maxDistance: 10 } } },
			// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
			{ name: /a/i, ref: { $ref: 'users', $id: 'x' }, tags: { $in: [/b/, 'c'] } }
		]) {
			const tree = parseFilter(filter);

			assert.ok(isSameClause(serialize(tree), filter));
			// A spread node is no parsed one: it serialises from its parts (by the serialiser itself, as `serialize` takes only a branded root).
			assert.deepEqual(serializeFilter({ ...tree }), filter);
		}
	});

	it('refuses an object mixing operators with fields', () => {
		refuses({ a: { $eq: 2, b: 1 } }, 'MixedOperators');
		refuses({ a: { $eq: 2, b: 1 } }, 'MixedOperators');
		refuses({ a: { $elemMatch: { $gt: 2, b: 1 } } }, 'MixedOperators');
	});

	it('refuses unsafe and $-prefixed segments, and positional ones; takes empty ones, as mongod does', () => {
		refuses(JSON.parse('{"__proto__": {"name": "x"}}'), 'UnsafeKey');
		refuses({ 'owner.constructor': 'x' }, 'UnsafeKey');
		refuses({ 'author.$where': 'x' }, 'OperatorSegment');
		refuses({ 'lines.$.qty': 1 }, 'PositionalInFilter');
		assert.deepEqual(serialize(parseFilter({ '': 3, 'a.': 2, 'a..b': 1 })), { '': 3, 'a.': 2, 'a..b': 1 });
	});

	it('reads a value compared whole as data, whatever its keys, as mongod does', () => {
		const raw = JSON.parse('{"meta": {"constructor": "Acme", "x": {"$budget": 1}}, "a": {"$eq": {"__proto__": {"$x": 1}}}, "b": {"$in": [{"x": 1, "$y": 2}, {"$ref": "c", "$id": 1, "$db": "d", "$z": 1}, [{"$w": 1}]]}, "c": {"$all": [{"$v": 1}]}, "d": {"$ne": {"prototype": 1}}, "$comment": {"$u": 1}}');
		const filter = parseFilter(raw);
		const written = serialize(filter) as { a: { $eq: object } };

		assert.ok(isSameClause(written, raw));
		assert.ok(Object.hasOwn(written.a.$eq, '__proto__'));
		assert.equal(Object.getPrototypeOf(written.a.$eq), Object.prototype);
		assert.deepEqual(comparisons(filter).map(({ path, value }) => [path.raw, value]), [['meta', raw.meta], ['a', raw.a.$eq], ['b', raw.b.$in[0]], ['b', raw.b.$in[1]], ['b', raw.b.$in[2]], ['c', raw.c.$all[0]], ['d', raw.d.$ne]]);
		// Its lone $eq of no $ key is an equality.
		assert.ok(isSameClause(serialize(canonical(filter)), { ...raw, a: raw.a.$eq }));
	});

	it('refuses an element mongod reads as operators: a $in\'s or $nin\'s led by a $ key, an $all\'s led by an operator', () => {
		assert.throws(() => parseFilter({ sub: { $in: [1, { $gt: 1 }] } }), { code: 'InvalidOperand', path: 'sub.$in.1' });
		assert.throws(() => parseFilter({ sub: { $nin: [{ $ref: 'c', x: 1 }] } }), { code: 'InvalidOperand', path: 'sub.$nin.0' });
		assert.throws(() => parseFilter({ sub: { $all: [{ $elemMatch: { a: 1 }, b: 1 }] } }), { code: 'MixedOperators', path: 'sub.$all.0' });
		assert.throws(() => parseFilter({ sub: { $all: [1, { $elemMatch: { a: 1 }, b: 1 }] } }), { code: 'InvalidOperand', path: 'sub.$all.1' });
		assert.throws(() => parseFilter({ sub: { $all: [1, { $elemMatch: { a: 1 } }] } }), { code: 'InvalidOperand' });
		for (const op of ['$all', '$bitsAllClear', '$bitsAllSet', '$bitsAnyClear', '$bitsAnySet', '$eq', '$exists', '$geoIntersects', '$geoNear', '$geoWithin', '$gt', '$gte', '$in', '$lt', '$lte', '$mod', '$ne', '$near', '$nearSphere', '$nin', '$options', '$regex', '$size', '$type', '$within', '$_internalExprEq']) {
			assert.throws(() => parseFilter({ sub: { $all: [{ [op]: 1 }] } }), { code: 'InvalidOperand', message: 'no $ expressions in $all', path: 'sub.$all.0' }, op);
			assert.throws(() => parseFilter({ sub: { $all: [1, Object.fromEntries([[op, 1], ['x', 1]])] } }), { code: 'InvalidOperand', path: 'sub.$all.1' }, op);
		}
		for (const op of ['$not', '$x', '$ref', '$id', '$and', '$where', '$expr', '$comment', '$maxDistance', '$minDistance', '$jsonSchema', '$text']) {
			assert.deepEqual(serialize(parseFilter({ sub: { $all: [{ [op]: 1 }] } })), { sub: { $all: [{ [op]: 1 }] } }, op);
		}
		assert.ok(isSameClause(serialize(parseFilter({ sub: { $all: [JSON.parse('{"x": 1, "$gte": 1}')] } })), { sub: { $all: [JSON.parse('{"x": 1, "$gte": 1}')] } }), 'a value led by a field');
		refuses({ sub: { $b: 1 } }, 'UnknownOperator');
		refuses({ sub: { $b: 1, x: 1 } }, 'MixedOperators');
	});

	it('reads $ref, $id and $db as an element\'s fields, wherever an element filter holds them, as mongod does', () => {
		const fields = (raw: object) => {
			const [clause] = parseFilter({ xs: { $elemMatch: raw } }).clauses;
			const [op] = clause?.kind === 'field' && clause.condition.kind === 'operators' ? clause.condition.ops : [];

			return op?.op === '$elemMatch' && op.match.kind === 'filter' ? op.match.filter.clauses.map(each => (each.kind === 'field' ? `${each.path.raw} ${each.condition.kind}` : each.kind)) : [];
		};

		assert.deepEqual(fields({ $ref: 'c' }), ['$ref equals']);
		assert.deepEqual(fields(JSON.parse('{"$ref": "c", "x": 1}')), ['$ref equals', 'x equals']);
		assert.deepEqual(fields(JSON.parse('{"x": 1, "$ref": "c", "$id": 1}')), ['x equals', '$ref equals', '$id equals']);
		assert.deepEqual(fields(JSON.parse('{"$ref": {"$eq": "c"}}')), ['$ref equals'], 'compared whole, as mongod does');
		assert.throws(() => parseFilter({ xs: { $elemMatch: JSON.parse('{"$ref": "c", "$gt": 1}') } }), { code: 'UnknownOperator', message: 'unknown top level operator: $gt' });

		const pull = parseUpdate({ $pull: { xs: JSON.parse('{"$ref": "c", "$id": 1}') } });
		const [entry] = pull.form === 'operators' ? pull.clauses[0]!.entries : [];

		assert.equal(entry?.op === '$pull' && entry.match.kind, 'filter', 'mongod pulls every element of those fields');
		assert.ok(isSameClause(serialize(canonical(pull)), { $pull: { xs: JSON.parse('{"$ref": "c", "$id": 1}') } }), 'rebuilt from its parts');
		assert.throws(() => parseFilter({ xs: { $elemMatch: JSON.parse('{"$ref": "c", "$and": [{"$id": 1}]}') } }), { code: 'UnknownOperator', message: 'unknown top level operator: $id' }, 'only at the element filter\'s top');
	});

	it('holds a DBRef\'s own field at a valueKey segment, which moves with the element and no path names', () => {
		const filter = parseFilter({ a: { $elemMatch: JSON.parse('{"$id": {"$x": 1}, "x": 1}') } });
		const within = pathMatcher(['a'], { relation: 'within' });

		assert.deepEqual(comparisons(filter, undefined, { expand: within }).map(({ path }) => [path.raw, path.segments.map(({ kind }) => kind).join(',')]), [['a.$id', 'field,valueKey'], ['a.$id.$x', 'field,valueKey,valueKey'], ['a.x', 'field,field']]);
		assert.ok(isSameClause(serialize(mapPaths(filter, [{ from: 'a', to: 'b' }])), { b: { $elemMatch: JSON.parse('{"$id": {"$x": 1}, "x": 1}') } }));
		assert.ok(isSameClause(serialize(mapPaths(filter, [{ from: 'a.x', to: 'a.y' }])), { a: { $elemMatch: JSON.parse('{"$id": {"$x": 1}, "y": 1}') } }));
		assert.ok(isSameClause(serialize(mapPaths(parseUpdate({ $pull: { xs: JSON.parse('{"$ref": "c", "$id": 1}') } }), [{ from: 'xs', to: 'ys' }])), { $pull: { ys: JSON.parse('{"$ref": "c", "$id": 1}') } }));
		assert.equal(mapValues(parseUpdate({ $pull: { a: JSON.parse('{"$ref": "c", "$id": 1}') } }), pathMatcher(['a']), () => 'x').kind, 'update', 'a reaches no value: the DBRef is fields of the element');

		// Moved into another schema, read as it reads them there; too long a move refused at the moved path.
		const moved = mapPaths(filter, [{ from: 'a', to: 'b' }], { resolve: (prefix, text) => ({ isDeclared: text === '$id' && prefix.join('.') === 'b', kind: 'field' }) });
		const [clause] = moved.clauses;
		const [op] = clause?.kind === 'field' && clause.condition.kind === 'operators' ? clause.condition.ops : [];
		const fields = op?.op === '$elemMatch' && op.match.kind === 'filter' ? op.match.filter.clauses : [];

		assert.deepEqual(fields.map(each => (each.kind === 'field' ? [each.path.raw, each.path.isDeclared] : [])), [['$id', true], ['x', false]]);
		assert.throws(() => mapPaths(filter, [{ from: 'a', to: Array.from({ length: 180 }, () => 'b').join('.') }]), { code: 'InvalidClause', path: `${Array.from({ length: 180 }, () => 'b').join('.')}.$id` });
	});

	it('compares a document holding $ref and $id whole, beside any keys, as mongod does', () => {
		for (const value of [{ $foo: 1, $id: 1, $ref: 'c' }, { $id: 1, $ref: 'c', x: 1 }, { $gt: 1, $id: 1, $ref: 'c' }]) {
			assert.deepEqual(parseFilter({ r: value }).clauses[0], { condition: { kind: 'equals', value }, kind: 'field', path: { field: 'r', raw: 'r', segments: [{ kind: 'field', text: 'r' }] } });
			assert.throws(() => parseFilter({ r: { $not: value } }), { code: 'UnknownOperator' });
		}
		refuses({ r: { $ref: 'c', x: 1 } }, 'MixedOperators');
		refuses({ r: { $ref: 'c' } }, 'UnknownOperator');
	});

	it('refuses an operator outside MongoDB\'s set, or in the wrong place', () => {
		refuses({ name: { $like: 'a' } }, 'UnknownOperator');
		refuses({ $eq: 1 }, 'UnknownOperator');
		refuses({ name: { $and: [] } }, 'UnknownOperator');
		refuses({ $expr: { $push: '$a' } }, 'UnknownOperator');
		refuses({ shifts: { $elemMatch: { $where: 'x' } } }, 'InvalidClause');
	});

	it('refuses operands MongoDB refuses', () => {
		refuses({ $or: [] }, 'InvalidOperand');
		refuses({ $and: [1] }, 'InvalidOperand');
		refuses({ _id: { $in: 'a' } }, 'InvalidOperand');
		refuses({ name: { $not: { a: 1 } } }, 'UnknownOperator');
		refuses('name', 'InvalidClause');
	});

	it('reads digits without a schema both ways', () => {
		const { path } = fieldConditions(parseFilter({ 'lines.0.productId': 'x' }))[0]!;

		assert.equal(path.field, 'lines.productId');
		assert.deepEqual(path.segments.map(segment => segment.kind), ['field', 'digits', 'field']);
		assert.equal(pathMatcher(['lines.productId']).matches(path), true);
		assert.equal(pathMatcher(['lines.0.productId']).matches(path), true);
	});
});

describe('fieldConditions()', () => {
	it('names each path, through logical operators, $not and $elemMatch, in order', () => {
		const filter = parseFilter({
			$nor: [{ tags: 'c' }],
			$or: [{ name: 'a' }, { _id: { $in: ['b'] } }],
			shifts: { $all: [{ $elemMatch: { owner: { $regex: '^u' } } }], $elemMatch: { $or: [{ owner: 'u' }], startAt: { $not: { $gt: 1 } } } }
		});

		assert.deepEqual(fieldConditions(filter).map(({ path }) => path.raw), ['tags', 'name', '_id', 'shifts', 'shifts.owner', 'shifts.owner', 'shifts.startAt']);
		assert.deepEqual(fieldConditions(filter, { through: 'and' }).map(({ path }) => path.raw), ['shifts', 'shifts.owner', 'shifts.startAt']);
		assert.deepEqual(fieldConditions(filter).find(({ path }) => path.raw === 'shifts.startAt')?.context.logical, ['elemMatch']);
	});

	it('does not name the keys of a value compared whole', () => {
		assert.deepEqual(fieldConditions(parseFilter({ owner: { _id: 'o', name: 'n' } })).map(({ path }) => path.raw), ['owner']);
	});
});

describe('comparisons() and filterReads()', () => {
	it('lists what each matched path is compared with', () => {
		const filter = parseFilter({ name: { $ne: 'x' }, tags: { $in: ['a', 'b'], $not: { $eq: 'c' } } });

		assert.deepEqual(comparisons(filter, pathMatcher(['tags'])).map(({ op, value }) => [op, value]), [['$in', 'a'], ['$in', 'b'], ['$eq', 'c']]);
	});

	it('reads $expr paths, and the whole row for an opaque clause', () => {
		const reads = filterReads(parseFilter({ $expr: { $gt: ['$total.amount', '$budget'] }, $where: 'x', name: 'a' }));

		assert.deepEqual(reads.paths.map(({ raw }) => raw), ['total.amount', 'budget', '', 'name']);
		assert.equal(reads.isWholeRow, true);
		assert.deepEqual(opaqueNodes(parseFilter({ $expr: { $function: { args: [], body: 'x', lang: 'js' } }, $or: [{ $text: { $search: 'x' } }] })).map(clause => clause.kind), ['expr', 'operator']);
	});
});

describe('equalityPins()', () => {
	it('refuses a seed holding a $ key in the row\'s _id, as mongod does', () => {
		for (const filter of [{ _id: { $eq: { $x: 1 } } }, { '_id.k': { $eq: { $x: 1 } } }, { _id: { k: { $x: 1 } } }, { _id: { $id: 1, $ref: 'c' } }, { _id: { $eq: { $id: { $x: 1 }, $ref: 'c' } } }]) {
			assert.throws(() => equalityPins(parseFilter(filter), 'mongoSeed'), { code: 'OperatorSegment' }, JSON.stringify(filter));
		}
		assert.deepEqual(equalityPins(parseFilter({ _id: { $eq: JSON.parse('{"$ref": "c", "$id": 1}') }, a: { $eq: { $x: 1 } } }), 'mongoSeed').map(({ path }) => path.raw), ['_id', 'a']);
	});

	it('pins what MongoDB seeds an upsert with, refusing a path matched twice', () => {
		const pins = (filter: object) => equalityPins(parseFilter(filter), 'mongoSeed').map(({ path, value }) => [path.raw, value]);

		assert.deepEqual(pins({ $or: [{ code: 'w' }, { code: { $in: ['w'] } }], _id: 'x' }), [['code', 'w'], ['_id', 'x']]);
		assert.deepEqual(pins({ code: { $all: ['w'] }, name: { $in: ['n', 'n'] } }), [['code', 'w'], ['name', 'n']]);
		assert.throws(() => pins({ $and: [{ code: 'w' }, { code: 'w' }] }), { code: 'MatchedTwice', message: 'cannot infer query fields to set, path \'code\' is matched twice' });
		assert.throws(() => pins({ 'coach': { name: 'a' }, 'coach.name': 'a' }), { code: 'MatchedTwice', message: 'cannot infer query fields to set, both paths \'coach.name\' and \'coach\' are matched' });
	});

	it('pins strictly what every row holds, and at the top level alone', () => {
		const filter = parseFilter({ $and: [{ key: 'annex' }], _id: { $eq: 'X' }, key: { $eq: 'west' }, name: { $eq: 'f', $exists: true }, parent: null, tags: ['s'] });

		assert.deepEqual(equalityPins(filter, 'everyRow').map(({ path, value }) => [path.raw, value]), [['_id', 'X'], ['name', 'f'], ['parent', null]]);
		assert.deepEqual(equalityPins(filter, 'topLevel').map(({ path, value }) => [path.raw, value]), [['_id', 'X'], ['key', 'west'], ['parent', null]]);
		assert.equal(pinnedId(filter), 'X');
	});
});

describe('mapValues() on a filter', () => {
	it('maps the operands of matched paths, through logical operators, $not and $elemMatch', () => {
		const filter = parseFilter({ $and: [{ $or: [{ name: 'a' }, { _id: 'b' }] }], shifts: { $elemMatch: { owner: 'u', startAt: { $gt: 1 } } }, tags: { $all: ['d'], $not: { $in: ['e'] } } });

		assert.deepEqual(serialize(mapValues(filter, () => true, upper)), { $and: [{ $or: [{ name: 'A' }, { _id: 'B' }] }], shifts: { $elemMatch: { owner: 'U', startAt: { $gt: 1 } } }, tags: { $all: ['D'], $not: { $in: ['E'] } } });
		assert.deepEqual(serialize(mapValues(filter, pathMatcher(['shifts.owner']), upper)), { $and: [{ $or: [{ name: 'a' }, { _id: 'b' }] }], shifts: { $elemMatch: { owner: 'U', startAt: { $gt: 1 } } }, tags: { $all: ['d'], $not: { $in: ['e'] } } });
	});

	it('returns the same tree when nothing changes', () => {
		const filter = parseFilter({ name: 'a', tags: { $in: ['b'] } });

		assert.equal(mapValues(filter, () => true, ({ value }) => value), filter);
		assert.equal(mapValues(filter, pathMatcher(['other']), upper), filter);
	});

	it('maps $expr literals compared with a matched field only when asked', () => {
		const filter = parseFilter({ $and: [{ $expr: { $eq: ['$ownerId', 'x'] } }] });

		assert.deepEqual(serialize(mapValues(filter, pathMatcher(['ownerId']), upper)), { $and: [{ $expr: { $eq: ['$ownerId', 'x'] } }] });
		assert.deepEqual(serialize(mapValues(filter, pathMatcher(['ownerId']), upper, { expr: true })), { $and: [{ $expr: { $eq: ['$ownerId', 'X'] } }] });
	});

	it('keeps a mapped element\'s condition a value: any document under $eq, a DBRef too', () => {
		const pull = parseUpdate({ $pull: { a: 5 } });

		assert.deepEqual(serialize(mapValues(pull, () => true, () => ({ x: 1 }))), { $pull: { a: { $eq: { x: 1 } } } });
		assert.deepEqual(serialize(mapValues(pull, () => true, () => ({ $id: 1, $ref: 'c' }))), { $pull: { a: { $eq: { $id: 1, $ref: 'c' } } } });
		assert.deepEqual(serialize(mapValues(parseUpdate({ $pull: { a: JSON.parse('{"$ref": "c", "$id": 1}') } }), () => true, () => ({ $gt: 1 }))), { $pull: { a: JSON.parse('{"$ref": {"$gt": 1}, "$id": {"$gt": 1}}') } }, 'a DBRef\'s own field compares whole');
		assert.deepEqual(serialize(mapValues(pull, () => true, () => [{ x: 1 }])), { $pull: { a: [{ x: 1 }] } });
		assert.deepEqual(serialize(mapValues(parseFilter({ a: 5 }), () => true, () => ({ x: 1 }))), { a: { x: 1 } }, 'a field\'s own condition stays an equality');
	});

	it('keeps a mapped value a value: a document with a $ key under $eq, never as operators', () => {
		assert.deepEqual(serialize(mapValues(parseFilter({ name: 'a' }), () => true, () => ({ $gt: 1 }))), { name: { $eq: { $gt: 1 } } });
		assert.deepEqual(serialize(mapValues(parseFilter({ name: 'a' }), () => true, () => ({ $y: 1, x: 1 }))), { name: { $eq: { $y: 1, x: 1 } } });
		assert.deepEqual(serialize(mapValues(parseFilter({ name: 'a' }), () => true, () => ({ $id: 1, $ref: 'c' }))), { name: { $id: 1, $ref: 'c' } });
		assert.deepEqual(serialize(mapValues(parseFilter({ name: { $ne: 'a' } }), () => true, () => ({ $gt: 1 }))), { name: { $ne: { $gt: 1 } } });
		assert.throws(() => mapValues(parseFilter({ name: { $in: ['a'] } }), () => true, () => ({ $gt: 1 })), { code: 'InvalidOperand' });
		assert.throws(() => mapValues(parseFilter({ name: { $all: ['a'] } }), () => true, () => ({ $elemMatch: { $gt: 1 } })), { code: 'InvalidOperand' });
		assert.throws(() => mapValues(parseFilter({ name: { $all: ['a'] } }), () => true, () => ({ $gt: 1 })), { code: 'InvalidOperand', message: 'no $ expressions in $all' });
		assert.deepEqual(serialize(mapValues(parseFilter({ name: 'a' }), () => true, () => ({ $foo: 1, $id: 1, $ref: 'c' }))), { name: { $foo: 1, $id: 1, $ref: 'c' } });

		const mapped = serialize(mapValues(parseFilter({ name: { $in: ['a'] } }), () => true, () => JSON.parse('{"__proto__": {"x": 1}}'))) as { name: { $in: object[] } };

		assert.ok(Object.hasOwn(mapped.name.$in[0]!, '__proto__'));
		assert.equal(Object.getPrototypeOf(mapped.name.$in[0]), Object.prototype);
	});
});

/** A constant an `$expr` reads as one: a scalar, or a bare list or document of them, nested. */
const arbConstant: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>(tie => ({
	value: fc.oneof(
		{ depthSize: 'small', maxDepth: 2 },
		fc.oneof(fc.string({ maxLength: 3 }).filter(text => !text.startsWith('$')), fc.integer(), fc.boolean(), fc.constant(null)),
		fc.array(tie('value'), { maxLength: 2 }),
		fc.dictionary(fc.constantFrom('id', 'namespace', 'qty'), tie('value'), { maxKeys: 2 })
	)
})).value;
const COMPARISON_OPERATORS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$cmp', '$in'] as const;
const fieldRefs = fc.constantFrom('$account', '$owner.name', '$$ROOT.total', '$$CURRENT.account');

/** `value` with `!` after each string in it, at any depth. */
function bang(value: unknown): unknown {
	if (typeof value === 'string') return `${value}!`;
	if (Array.isArray(value)) return value.map(bang);

	return isPlainObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, bang(item)])) : value;
}

describe('mapValues() on an $expr\'s named arguments', () => {
	/** `value` with each string in it, at any depth, upper-cased. */
	const deepUpper = (value: unknown): unknown => (typeof value === 'string' ? value.toUpperCase() : Array.isArray(value) ? value.map(deepUpper) : isPlainObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepUpper(item)])) : value);

	/** Each site offered, as `[op, path, logical steps, value]`, and the filter mapped by `deepUpper`. */
	function offered(raw: object, paths: readonly string[] = ['account', 'owner']): { mapped: unknown, sites: [string, string, string, unknown][] } {
		const sites: [string, string, string, unknown][] = [];
		const mapped = mapValues(parseFilter(raw), pathMatcher(paths), (site: ValueSite) => {
			sites.push([site.op, site.path.raw, site.context.logical.join('/'), site.value]);
			return deepUpper(site.value);
		}, { expr: true });

		return { mapped: serialize(mapped), sites };
	}

	it('reaches $cond\'s if, then and else, as its list form does', () => {
		const comparison = { $eq: ['$account', 'a'] };
		const then = { $in: ['$owner', ['b', 'c']] };
		const otherwise = { $lt: ['$$ROOT.account', 'd'] };
		const named = offered({ $or: [{ $expr: { $cond: { else: otherwise, if: comparison, then } } }, { x: 1 }] });
		const list = offered({ $or: [{ $expr: { $cond: [comparison, then, otherwise] } }, { x: 1 }] });

		assert.deepEqual(named.sites, [['$lt', 'account', 'or', 'd'], ['$eq', 'account', 'or', 'a'], ['$in', 'owner', 'or', 'b'], ['$in', 'owner', 'or', 'c']]);
		assert.deepEqual(named.sites.toSorted(), list.sites.toSorted());
		assert.deepEqual(named.mapped, { $or: [{ $expr: { $cond: { else: { $lt: ['$$ROOT.account', 'D'] }, if: { $eq: ['$account', 'A'] }, then: { $in: ['$owner', ['B', 'C']] } } } }, { x: 1 }] });
	});

	it('reaches $switch\'s branches, case and then, and its default', () => {
		const { mapped, sites } = offered({ $expr: { $switch: { branches: [{ case: { $eq: ['$account', 'a'] }, then: { $gt: ['$owner', 'b'] } }, { case: false, then: 'kept' }], default: { $ne: ['c', '$account'] } } } });

		assert.deepEqual(sites, [['$eq', 'account', '', 'a'], ['$gt', 'owner', '', 'b'], ['$ne', 'account', '', 'c']]);
		assert.deepEqual(mapped, { $expr: { $switch: { branches: [{ case: { $eq: ['$account', 'A'] }, then: { $gt: ['$owner', 'B'] } }, { case: false, then: 'kept' }], default: { $ne: ['C', '$account'] } } } });
	});

	it('reaches $let\'s vars and in, but not a constant a variable binds', () => {
		const { mapped, sites } = offered({ $expr: { $let: { in: { $and: ['$$isMine', { $ne: ['$owner', 'b'] }, { $eq: ['$account', '$$bound'] }] }, vars: { bound: 'k', isMine: { $eq: ['$account', 'a'] } } } } });

		assert.deepEqual(sites, [['$ne', 'owner', '', 'b'], ['$eq', 'account', '', 'a']]);
		assert.deepEqual(mapped, { $expr: { $let: { in: { $and: ['$$isMine', { $ne: ['$owner', 'B'] }, { $eq: ['$account', '$$bound'] }] }, vars: { bound: 'k', isMine: { $eq: ['$account', 'A'] } } } } });
	});

	it('reaches $filter\'s input, cond and limit, and $map\'s input and in', () => {
		const filter = offered({ $expr: { $filter: { cond: { $and: [{ $eq: ['$$this.qty', 'q'] }, { $eq: ['$owner', 'b'] }] }, input: { $concatArrays: ['$lines', [{ $eq: ['$account', 'a'] }]] }, limit: { $cond: [{ $eq: ['$account', 'c'] }, 1, 2] } } } });

		assert.deepEqual(filter.sites, [['$eq', 'owner', '', 'b'], ['$eq', 'account', '', 'a'], ['$eq', 'account', '', 'c']]);

		const map = offered({ $expr: { $anyElementTrue: [{ $map: { as: 'line', in: { $eq: ['$owner', 'b'] }, input: { $cond: { else: [], if: { $eq: ['$account', 'a'] }, then: '$lines' } } } }] } });

		assert.deepEqual(map.sites, [['$eq', 'owner', '', 'b'], ['$eq', 'account', '', 'a']]);
		assert.deepEqual(map.mapped, { $expr: { $anyElementTrue: [{ $map: { as: 'line', in: { $eq: ['$owner', 'B'] }, input: { $cond: { else: [], if: { $eq: ['$account', 'A'] }, then: '$lines' } } } }] } });
	});

	it('reaches $reduce\'s input, initialValue and in', () => {
		const { mapped, sites } = offered({ $expr: { $reduce: { in: { $or: ['$$value', { $eq: ['$owner', 'b'] }] }, initialValue: { $eq: ['$account', 'a'] }, input: { $ifNull: ['$lines', [{ $gte: ['$account', 'c'] }]] } } } });

		assert.deepEqual(sites, [['$eq', 'owner', '', 'b'], ['$eq', 'account', '', 'a'], ['$gte', 'account', '', 'c']]);
		assert.deepEqual(mapped, { $expr: { $reduce: { in: { $or: ['$$value', { $eq: ['$owner', 'B'] }] }, initialValue: { $eq: ['$account', 'A'] }, input: { $ifNull: ['$lines', [{ $gte: ['$account', 'C'] }]] } } } });
	});

	it('reaches every other operator\'s named arguments, a list among them, and keeps those not evaluated', () => {
		const body = 'function (x) { return x; }';
		const { mapped, sites } = offered({ $expr: { $and: [
			{ $convert: { input: { $eq: ['$account', 'a'] }, onNull: { $eq: ['$owner', 'b'] }, to: 'bool' } },
			{ $function: { args: [{ $eq: ['$account', 'c'] }], body, lang: 'js' } },
			{ $getField: { field: 'x', input: { $cond: { else: {}, if: { $eq: ['$owner', 'd'] }, then: { x: true } } } } },
			{ $anyElementTrue: { $zip: { inputs: [[{ $eq: ['$account', 'e'] }]] } } },
			{ $first: { $sortArray: { input: [{ $eq: ['$owner', 'f'] }], sortBy: 1 } } }
		] } });

		assert.deepEqual(sites.map(([, , , value]) => value), ['a', 'b', 'c', 'd', 'e', 'f']);
		assert.deepEqual((mapped as { $expr: { $and: { $function?: { body: string } }[] } }).$expr.$and[1]!.$function!.body, body);
	});

	it('pairs no $path where $let, $map or $filter rebinds CURRENT; $$ROOT still pairs', () => {
		const rebound = [
			{ $let: { in: { $and: [{ $eq: ['$account', 'x'] }, { $eq: ['$$CURRENT.account', 'x'] }, { $eq: ['$$ROOT.account', 'a'] }] }, vars: { CURRENT: '$sub' } } },
			{ $anyElementTrue: { $map: { as: 'CURRENT', in: { $or: [{ $eq: ['$account', 'x'] }, { $eq: ['$$ROOT.account', 'a'] }] }, input: '$lines' } } },
			{ $size: { $filter: { as: 'CURRENT', cond: { $or: [{ $eq: ['$account', 'x'] }, { $eq: ['$$ROOT.account', 'a'] }] }, input: '$lines' } } }
		];

		for (const expression of rebound) {
			assert.deepEqual(offered({ $expr: expression }).sites, [['$eq', 'account', '', 'a']], JSON.stringify(expression));
		}

		const outside = offered({ $expr: { $let: { in: true, vars: { CURRENT: { $eq: ['$account', 'a'] } } } } });

		assert.deepEqual(outside.sites, [['$eq', 'account', '', 'a']], 'a binding reads the scope outside');
	});

	it('reaches a comparison on the other side of a matched one', () => {
		const { mapped, sites } = offered({ $expr: { $eq: ['$account', { $cond: { else: 'a', if: { $eq: ['$owner', 'b'] }, then: 'c' } }] } });

		assert.deepEqual(sites, [['$eq', 'owner', '', 'b']]);
		assert.deepEqual(mapped, { $expr: { $eq: ['$account', { $cond: { else: 'a', if: { $eq: ['$owner', 'B'] }, then: 'c' } }] } });
		assert.deepEqual(offered({ $expr: { $in: ['$account', [{ $cond: [{ $eq: ['$owner', 'b'] }, 'c', 'd'] }]] } }).sites, [['$eq', 'owner', '', 'b']]);
	});

	it('offers a bare list or document of constants whole, as its $literal would be', () => {
		const accounts = offered({ $expr: { $eq: ['$accounts', ['x', 'y']] } }, ['accounts']);

		assert.deepEqual(accounts.sites, [['$eq', 'accounts', '', ['x', 'y']]]);
		assert.deepEqual(accounts.mapped, { $expr: { $eq: ['$accounts', ['X', 'Y']] } });

		const subject = offered({ $expr: { $ne: ['$subject', { id: 's', namespace: 'n' }] } }, ['subject']);

		assert.deepEqual(subject.sites, [['$ne', 'subject', '', { id: 's', namespace: 'n' }]]);
		assert.deepEqual(subject.mapped, { $expr: { $ne: ['$subject', { id: 'S', namespace: 'N' }] } });

		const listed = offered({ $expr: { $in: ['$subject', [{ id: 's', namespace: 'n' }]] } }, ['subject']);

		assert.deepEqual(listed.sites, [['$in', 'subject', '', { id: 's', namespace: 'n' }]], '$in\'s list item by item, each whole');
		assert.deepEqual(listed.mapped, { $expr: { $in: ['$subject', [{ id: 'S', namespace: 'N' }]] } });

		const meta = offered({ $expr: { $ne: ['$meta', { label: 'u', owner: 'u' }] } }, ['meta']);

		assert.deepEqual(meta.sites, [['$ne', 'meta', '', { label: 'u', owner: 'u' }]]);
		assert.deepEqual(meta.mapped, { $expr: { $ne: ['$meta', { label: 'U', owner: 'U' }] } });

		const lines = offered({ $expr: { $in: [{ product: 'p', qty: 1 }, '$lines'] } }, ['lines']);

		assert.deepEqual(lines.sites, [['$in', 'lines', '', { product: 'p', qty: 1 }]]);
		assert.deepEqual(lines.mapped, { $expr: { $in: [{ product: 'P', qty: 1 }, '$lines'] } });

		const nested = offered({ $expr: { $gte: [[['x'], { at: [1, 'y'] }], '$$ROOT.accounts'] } }, ['accounts']);

		assert.deepEqual(nested.sites, [['$gte', 'accounts', '', [['x'], { at: [1, 'y'] }]]]);
		assert.deepEqual(nested.mapped, { $expr: { $gte: [[['X'], { at: [1, 'Y'] }], '$$ROOT.accounts'] } });
	});

	it('writes a mapped list or document back as a constant, in $literal where it would read as an expression', () => {
		const filter = parseFilter({ $expr: { $eq: ['$accounts', ['x']] } });
		const mapped = (value: unknown) => serialize(mapValues(filter, pathMatcher(['accounts']), () => value, { expr: true }));

		assert.deepEqual(mapped(['y', { id: 'z' }]), { $expr: { $eq: ['$accounts', ['y', { id: 'z' }]] } });
		assert.deepEqual(mapped(['$y']), { $expr: { $eq: ['$accounts', { $literal: ['$y'] }] } });
		assert.deepEqual(mapped({ 'a.b': 1 }), { $expr: { $eq: ['$accounts', { $literal: { 'a.b': 1 } }] } });
		assert.deepEqual(mapped({ $gt: 1 }), { $expr: { $eq: ['$accounts', { $literal: { $gt: 1 } }] } });
	});

	it('walks a list or document that isn\'t all constants, and keeps one nothing in it changes', () => {
		const partial = parseFilter({ $expr: { $eq: ['$accounts', ['x', '$other']] } });

		assert.equal(mapValues(partial, pathMatcher(['accounts']), () => 'changed', { expr: true }), partial);
		assert.deepEqual(offered({ $expr: { $eq: ['$flag', { a: { $eq: ['$account', 'x'] }, b: 'y' }] } }, ['account', 'flag']).sites, [['$eq', 'account', '', 'x']]);

		const whole = parseFilter({ $expr: { $and: [{ $eq: ['$accounts', ['x', { id: 'y' }]] }, { $in: ['$accounts', [{ id: 'z' }]] }] } });

		assert.equal(mapValues(whole, pathMatcher(['accounts']), ({ value }) => value, { expr: true }), whole);
	});

	it('returns the same tree, branded, and leaves the input as it was, when nothing changes', () => {
		const raw = { $expr: { $and: [{ $cond: { else: false, if: { $eq: ['$account', 'a'] }, then: true } }, { $switch: { branches: [{ case: { $eq: ['$owner', 'b'] }, then: true }], default: false } }] } };
		const copy = cloneClause(raw);
		const filter = parseFilter(raw);

		assert.equal(mapValues(filter, () => true, ({ value }) => value, { expr: true }), filter);
		assert.equal(mapValues(filter, pathMatcher(['other']), upper, { expr: true }), filter);

		const mapped = mapValues(filter, pathMatcher(['owner']), upper, { expr: true });

		assert.ok(isFilterTree(mapped));
		assert.deepEqual(raw, copy);
		assert.deepEqual(serialize(filter), copy);
		assert.deepEqual(serialize(mapped), { $expr: { $and: [{ $cond: { else: false, if: { $eq: ['$account', 'a'] }, then: true } }, { $switch: { branches: [{ case: { $eq: ['$owner', 'B'] }, then: true }], default: false } }] } });
	});

	it('offers $cond\'s object form the sites its list form offers, in any logical', async () => {
		const paths = ['account', 'owner', 'total'];
		const comparison = fc.tuple(fc.constantFrom(...COMPARISON_OPERATORS), fieldRefs, fc.oneof(arbConstant, arbConstant.map(value => ({ $literal: value }))), fc.boolean())
			.map(([op, ref, value, isLeft]) => ({ [op]: isLeft ? [ref, value] : [value, ref] }));
		const argument = fc.oneof(comparison, arbExpression({ maxDepth: 2 }), fc.tuple(comparison, arbExpression({ maxDepth: 1 })).map(([left, right]) => ({ $and: [left, right] })));

		await fc.assert(fc.property(argument, argument, argument, fc.constantFrom('$and', '$or', '$nor'), (condition, then, otherwise, op) => {
			const run = (expression: object) => {
				const sites: [string, string, string, unknown][] = [];

				try {
					const mapped = mapValues(parseFilter({ [op]: [{ $expr: expression }] }), pathMatcher(paths), (site: ValueSite) => {
						sites.push([site.op, site.path.raw, site.context.logical.join('/'), site.value]);
						return bang(site.value);
					}, { expr: true });

					return { mapped: serialize(mapped) as Record<string, { $expr: { $cond: unknown } }[]>, sites };
				} catch (error) {
					return { error: (error as { code?: unknown }).code };
				}
			};
			const list = run({ $cond: [condition, then, otherwise] });
			// eslint-disable-next-line perfectionist/sort-objects -- The list form's order, so the sites come in the same order.
			const named = run({ $cond: { if: condition, then, else: otherwise } });

			if ('error' in list || 'error' in named) {
				assert.deepEqual('error' in named && named.error, 'error' in list && list.error);
				return;
			}

			assert.deepEqual(named.sites, list.sites);

			const [ifNode, thenNode, elseNode] = list.mapped[op]![0]!.$expr.$cond as unknown[];

			// eslint-disable-next-line perfectionist/sort-objects -- The order given is what is kept.
			assert.deepEqual(named.mapped[op]![0]!.$expr.$cond, { if: ifNode, then: thenNode, else: elseNode });
		}));
	});

	it('offers a bare list or document of constants as its $literal: the same sites, either side, $in\'s list item by item', async () => {
		await fc.assert(fc.property(fc.constantFrom(...COMPARISON_OPERATORS), fieldRefs, arbConstant, fc.boolean(), (op, ref, value, isLeft) => {
			const run = (constant: unknown) => {
				const sites: [string, string, string, unknown][] = [];
				const mapped = mapValues(parseFilter({ $expr: { [op]: isLeft ? [ref, constant] : [constant, ref] } }), pathMatcher(['account', 'owner', 'total']), (site: ValueSite) => {
					sites.push([site.op, site.path.raw, site.context.logical.join('/'), site.value]);
					return bang(site.value);
				}, { expr: true });

				parseFilter(serialize(mapped));
				return sites;
			};

			// A bare document is offered as a plain object, a $literal's as its parse copied it: prototypes aside.
			assert.ok(isSameClause(run(value), run({ $literal: value }), { prototypes: false }));
		}));
	});
});

describe('and() and or()', () => {
	it('drops empty filters, keeps a lone one as it is, and nests the rest whole', () => {
		const a = parseFilter({ name: 'a' });
		const b = parseFilter({ name: 'b' });
		const empty = parseFilter({});

		assert.equal(and(empty, a), a);
		assert.deepEqual(serialize(and(a, b)), { $and: [{ name: 'a' }, { name: 'b' }] });
		assert.equal(or(a, empty), empty);
		assert.deepEqual(serialize(or(a, b)), { $or: [{ name: 'a' }, { name: 'b' }] });
		assert.deepEqual(serialize(and()), {});
	});
});
