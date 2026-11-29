import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ClauseErrorCode } from '../errors.js';

import { isSameClause } from '../../testing/index.js';
import { and, comparisons, equalityPins, fieldConditions, filterReads, mapValues, opaqueNodes, or, parseFilter, pathMatcher, pinnedId, serialize } from '../index.js';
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

	it('refuses an unsafe or $-prefixed key inside a value compared whole', () => {
		refuses({ sub: { constructor: 'x', label: 'a' } }, 'UnsafeKey');
		refuses({ sub: { $in: [{ label: { $gt: 1 } }] } }, 'OperatorSegment');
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

	it('refuses a mapped value that would read as operators', () => {
		assert.throws(() => mapValues(parseFilter({ name: 'a' }), () => true, () => ({ $gt: 1 })), { code: 'OperatorSegment' });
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
