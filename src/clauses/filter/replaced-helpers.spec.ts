/**
 * The cases of 1.x's `filter-values.spec.ts` (`mapFilterValues`, `filterPaths`), on what replaced them: `mapValues` over a
 * parsed filter and `fieldConditions`. Each keeps its expected output but the ones a parse now refuses, which say so.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ObjFilter } from '../../filter.js';
import type { ValueSite } from '../sites.js';

import { fieldConditions, mapValues, parseFilter, serialize } from '../index.js';

interface Roster {
	_id: string,
	name: string,
	owner: { _id: string, name: string },
	shifts: Shift[],
	tags: string[]
}

interface Shift {
	endAt: Date,
	owner: string,
	startAt: Date
}

const everyPath = () => true;

function filterPaths(filter: object): string[] {
	return [...new Set(fieldConditions(parseFilter(filter)).map(({ path }) => path.raw))];
}

function mapFilterValues(filter: object, map: (site: ValueSite) => unknown): unknown {
	return serialize(mapValues(parseFilter<Roster>(filter), everyPath, map));
}

function visits(filter: object): [string, string, unknown][] {
	const seen: [string, string, unknown][] = [];

	mapValues(parseFilter(filter), everyPath, ({ op, path, value }) => {
		seen.push([path.raw, op, value]);
		return value;
	});
	return seen;
}

const upper = ({ value }: ValueSite) => (typeof value === 'string' ? value.toUpperCase() : value);

describe('mapValues() over a filter, as mapFilterValues() was', () => {
	it('maps an equality value as $eq', () => {
		assert.deepEqual(mapFilterValues({ name: 'a', owner: { _id: 'o', name: 'n' } }, upper), { name: 'A', owner: { _id: 'o', name: 'n' } });
		assert.deepEqual(visits({ name: 'a' }), [['name', '$eq', 'a']]);
	});

	it('passes an embedded document or array compared whole as one value', () => {
		assert.deepEqual(visits({ owner: { _id: 'o', name: 'n' }, tags: ['a', 'b'] }), [
			['owner', '$eq', { _id: 'o', name: 'n' }],
			['tags', '$eq', ['a', 'b']]
		]);
	});

	it('maps comparison operands under their operator', () => {
		const from = new Date('2026-10-01T00:00:00Z');
		const to = new Date('2026-10-08T00:00:00Z');

		assert.deepEqual(visits({ 'name': { $ne: 'x' }, 'shifts.startAt': { $gte: from, $lt: to } }), [
			['name', '$ne', 'x'],
			['shifts.startAt', '$gte', from],
			['shifts.startAt', '$lt', to]
		]);
	});

	it('maps each item of $in, $nin and $all', () => {
		assert.deepEqual(mapFilterValues({ _id: { $in: ['a', 'b'] }, name: { $nin: ['c'] }, tags: { $all: ['d'] } }, upper), {
			_id: { $in: ['A', 'B'] },
			name: { $nin: ['C'] },
			tags: { $all: ['D'] }
		});
	});

	it('refuses a list operand that is not a list, which 1.x mapped as one value', () => {
		assert.throws(() => mapFilterValues({ _id: { $in: 'a' } }, upper), { code: 'InvalidOperand' });
	});

	it('recurses into $and, $or and $nor with the same paths', () => {
		assert.deepEqual(mapFilterValues({ $and: [{ $or: [{ name: 'a' }, { _id: 'b' }] }], $nor: [{ tags: 'c' }] }, upper), {
			$and: [{ $or: [{ name: 'A' }, { _id: 'B' }] }],
			$nor: [{ tags: 'C' }]
		});
	});

	it('maps the operands under $not', () => {
		assert.deepEqual(visits({ name: { $not: { $eq: 'a' } } }), [['name', '$eq', 'a']]);
	});

	it('maps an $elemMatch condition by the element\'s full path', () => {
		assert.deepEqual(visits({ shifts: { $elemMatch: { owner: 'u', startAt: { $gt: 1 } } } }), [
			['shifts.owner', '$eq', 'u'],
			['shifts.startAt', '$gt', 1]
		]);
		assert.deepEqual(visits({ tags: { $elemMatch: { $in: ['a'] } } }), [['tags', '$in', 'a']]);
		assert.deepEqual(visits({ shifts: { $elemMatch: { $or: [{ owner: 'u' }] } } }), [['shifts.owner', '$eq', 'u']]);
	});

	it('maps an $elemMatch inside $all by the element’s full path', () => {
		assert.deepEqual(visits({ shifts: { $all: [{ $elemMatch: { owner: 'u' } }, { $elemMatch: { startAt: { $gt: 1 } } }] } }), [
			['shifts.owner', '$eq', 'u'],
			['shifts.startAt', '$gt', 1]
		]);
	});

	it('copies operators that take no field value', () => {
		const filter = {
			$comment: 'c',
			$expr: { $eq: ['$name', 'a'] },
			$text: { $search: 'a' },
			name: { $exists: true, $options: 'i', $regex: 'a' },
			tags: { $size: 2, $type: 'array' }
		} as ObjFilter<Roster>;

		assert.deepEqual(visits(filter), []);
		assert.deepEqual(mapFilterValues(filter, upper), filter);
	});

	it('leaves the filter it was given unchanged', () => {
		const filter: ObjFilter<Roster> = { $or: [{ name: 'a' }], _id: { $in: ['b'] } };

		mapFilterValues(filter, upper);

		assert.deepEqual(filter, { $or: [{ name: 'a' }], _id: { $in: ['b'] } });
	});

	it('refuses a __proto__ field, which 1.x kept as a field', () => {
		assert.throws(() => mapFilterValues(JSON.parse('{"__proto__": {"name": "x"}, "$and": [{"__proto__": {"$ne": 1}}]}'), upper), { code: 'UnsafeKey' });
	});
});

describe('fieldConditions(), as filterPaths() was', () => {
	it('lists each field a filter names, including through logical operators', () => {
		assert.deepEqual(filterPaths({ $nor: [{ tags: 'c' }], $or: [{ name: 'a' }, { _id: { $in: ['b'] } }] }), ['tags', 'name', '_id']);
	});

	it('names a field whatever its operator takes, value or not', () => {
		assert.deepEqual(filterPaths({ name: { $options: 'i', $regex: '^a' }, tags: { $exists: true, $size: 1 } }), ['name', 'tags']);
	});

	it('names the fields under $elemMatch and $not by their full path, after the array', () => {
		assert.deepEqual(filterPaths({ shifts: { $elemMatch: { $or: [{ owner: 'u' }], startAt: { $not: { $gt: 1 } } } } }), ['shifts', 'shifts.owner', 'shifts.startAt']);
		assert.deepEqual(filterPaths({ tags: { $elemMatch: { $in: ['a'] } } }), ['tags']);
	});

	it('names the fields of an $elemMatch inside $all', () => {
		assert.deepEqual(filterPaths({ shifts: { $all: [{ $elemMatch: { owner: { $regex: '^u' } } }] } }), ['shifts', 'shifts.owner']);
	});

	it('does not name the keys of an embedded document compared whole', () => {
		assert.deepEqual(filterPaths({ owner: { _id: 'o', name: 'n' } }), ['owner']);
	});
});
