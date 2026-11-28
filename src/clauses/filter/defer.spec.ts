import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FilterClause } from '../index.js';

import { canonical, comparisons, conditionLeaves, equalityPins, fieldConditions, filterReads, mapPaths, mapValues, opaqueNodes, parseFilter, pathMatcher, replaceClauses, serialize, split } from '../index.js';

const defer = { match: pathMatcher(['customer'], { relation: 'within' }) };
const kinds = (clauses: readonly FilterClause[]) => clauses.map(({ kind }) => kind);

describe('deferred clauses', () => {
	it('keep a clause below a deferred prefix unread, and serialise it back exactly', () => {
		const raw = { 'customer.name': { $regex: '^a', $unknownToThisSchema: 1 }, 'customer.tags.0': { $deep: { $deeper: 1 } }, 'status': 'open' };
		const filter = parseFilter(raw, { defer });

		assert.deepEqual(kinds(filter.clauses), ['deferred', 'deferred', 'field']);
		assert.deepEqual(serialize(filter), raw);
		assert.deepEqual(serialize(canonical(filter)), raw);
		assert.equal(filter.clauses[0]!.kind === 'deferred' && filter.clauses[0]!.value, raw['customer.name']);
	});

	it('read the prefix itself as ever', () => {
		assert.throws(() => parseFilter({ customer: { $unknown: 1 } }, { defer }), { code: 'UnknownOperator' });
		assert.deepEqual(kinds(parseFilter({ customer: 'c1' }, { defer }).clauses), ['field']);
	});

	it('defer in $and arms, and never inside $or, $nor, $not or $elemMatch', () => {
		assert.deepEqual(kinds((parseFilter({ $and: [{ 'customer.name': 'a' }] }, { defer }).clauses[0] as Extract<FilterClause, { kind: 'logical' }>).arms[0]!.clauses), ['deferred']);
		assert.deepEqual(kinds((parseFilter({ $and: [{ 'customer.name': 'a' }] }, { defer: { ...defer, through: 'top' } }).clauses[0] as Extract<FilterClause, { kind: 'logical' }>).arms[0]!.clauses), ['field']);

		for (const raw of [{ $or: [{ 'customer.name': { $bogus: 1 } }] }, { $nor: [{ 'customer.name': { $bogus: 1 } }] }, { lines: { $elemMatch: { 'customer.name': { $bogus: 1 } } } }]) {
			assert.throws(() => parseFilter(raw, { defer }), { code: 'UnknownOperator' }, JSON.stringify(raw));
		}

		assert.deepEqual(kinds(parseFilter({ 'customer.name': { $not: { $eq: 1 } } }, { defer }).clauses), ['deferred'], 'a $not under the field is its value');
	});

	it('still check the key itself: unsafe and $-prefixed segments are refused', () => {
		assert.throws(() => parseFilter(JSON.parse('{"customer.__proto__.x": 1}'), { defer }), { code: 'UnsafeKey', path: 'customer.__proto__.x' });
		assert.throws(() => parseFilter({ 'customer.$where': 1 }, { defer }), { code: 'OperatorSegment' });
	});

	it('leave depth to the later parse', () => {
		let deep: unknown = 1;

		for (let level = 0; level < 300; level++) deep = { x: deep };

		assert.deepEqual(kinds(parseFilter({ 'customer.a': deep }, { defer }).clauses), ['deferred']);
		assert.throws(() => parseFilter({ 'other.a': deep }, { defer }), { code: 'NestingDepth' });
	});

	it('are never a pin or a comparison: opaque at their path', () => {
		const filter = parseFilter({ 'customer.id': { $in: [1, 2] }, 'customer.name': 'a', 'status': 'open' }, { defer });

		assert.deepEqual(equalityPins(filter, 'everyRow').map(({ path }) => path.raw), ['status']);
		assert.deepEqual(equalityPins(filter, 'mongoSeed').map(({ path }) => path.raw), ['status']);
		assert.deepEqual(comparisons(filter).map(({ path }) => path.raw), ['status']);
		assert.deepEqual(conditionLeaves(filter).map(({ path }) => path.raw), ['status']);
		assert.deepEqual(fieldConditions(filter).map(({ path }) => path.raw), ['status']);
		assert.deepEqual(opaqueNodes(filter).map(clause => clause.kind === 'deferred' && clause.path.raw), ['customer.id', 'customer.name']);

		const reads = filterReads(filter);

		assert.deepEqual(reads.paths.map(({ raw }) => raw), ['customer.id', 'customer.name', 'status']);
		assert.equal(reads.wholeRow, false);
	});

	it('are left alone by the transforms', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });

		assert.deepEqual(serialize(mapValues(filter, () => true, () => 'changed')), { 'customer.name': 'a', 'status': 'changed' });
		assert.deepEqual(serialize(mapPaths(filter, path => `moved.${path.raw}`)), { 'customer.name': 'a', 'moved.status': 'open' });
		assert.deepEqual(serialize(replaceClauses(filter, () => true, () => null)), { 'customer.name': 'a' });
	});

	it('are handed over by split, relative to their prefix', () => {
		const filter = parseFilter({ '$and': [{ 'customer.name': 'b' }, { 'customer.tier': 2 }], 'customer.name': 'a', 'status': 'open' }, { defer });
		const { deferred, matched, rest } = split(filter, clause => clause.kind === 'deferred');

		assert.deepEqual(serialize(rest), { status: 'open' });
		assert.deepEqual(serialize(matched), { $and: [{ 'customer.name': 'b' }, { 'customer.tier': 2 }, { 'customer.name': 'a' }] });
		assert.deepEqual(deferred.map(({ filter: part, prefix }) => [prefix.raw, part]), [['customer', { $and: [{ name: 'b' }, { tier: 2 }, { name: 'a' }] }]]);
	});
});
