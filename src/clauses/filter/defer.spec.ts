import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FilterClause } from '../index.js';

import { and, canonical, comparisons, conditionLeaves, deferredParts, equalityPins, fieldConditions, filterReads, mapPaths, mapValues, opaqueNodes, parseFilter, pathMatcher, replaceClauses, serialize, split } from '../index.js';

const defer = { match: pathMatcher(['customer'], { relation: 'within' }) };
const keep = { deferred: 'keep' } as const;
const kinds = (clauses: readonly FilterClause[]) => clauses.map(({ kind }) => kind);

describe('deferred clauses', () => {
	it('keep a clause below a deferred prefix unread, and serialise it back exactly when told to keep it', () => {
		const raw = { 'customer.name': { $regex: '^a', $unknownToThisSchema: 1 }, 'customer.tags.0': { $deep: { $deeper: 1 } }, 'status': 'open' };
		const filter = parseFilter(raw, { defer });

		assert.deepEqual(kinds(filter.clauses), ['deferred', 'deferred', 'field']);
		assert.deepEqual(serialize(filter, keep), raw);
		assert.deepEqual(serialize(canonical(filter), keep), raw);
		assert.equal(filter.clauses[0]!.kind === 'deferred' && filter.clauses[0]!.value, raw['customer.name']);
	});

	it('are refused by serialize unless kept: unread, they are no clause to send', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });

		assert.throws(() => serialize(filter), { code: 'InvalidClause' });
		assert.throws(() => serialize(and(filter, parseFilter({ b: 1 }))), { code: 'InvalidClause' });
		assert.deepEqual(serialize(split(filter, clause => clause.kind === 'deferred').rest), { status: 'open' });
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

	it('check the value as plain data of no grammar: unsafe keys, holes, cycles, depth; operators allowed', () => {
		const cyclic: Record<string, unknown> = {};

		cyclic['self'] = cyclic;
		// oxlint-disable-next-line no-sparse-arrays
		const sparse = [1, , 2];

		assert.throws(() => parseFilter({ 'customer.name': JSON.parse('{"$in": [{"__proto__": 1}]}') }, { defer }), { code: 'UnsafeKey' });
		assert.throws(() => parseFilter({ 'customer.name': { $in: sparse } }, { defer }), { code: 'SparseArray' });
		assert.throws(() => parseFilter({ 'customer.name': cyclic }, { defer }), { code: 'NotPlainData' });

		let deep: unknown = 1;

		for (let level = 0; level < 300; level++) deep = { x: deep };

		assert.throws(() => parseFilter({ 'customer.a': deep }, { defer }), { code: 'NestingDepth' });
		assert.deepEqual(kinds(parseFilter({ 'customer.a': { $anything: { $nested: [1] } } }, { defer }).clauses), ['deferred']);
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

	it('are left alone by mapValues and replaceClauses; mapPaths moves their key whole', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });

		assert.deepEqual(serialize(mapValues(filter, () => true, () => 'changed'), keep), { 'customer.name': 'a', 'status': 'changed' });
		assert.deepEqual(serialize(mapPaths(filter, path => `moved.${path.raw}`), keep), { 'moved.customer.name': 'a', 'moved.status': 'open' });
		assert.deepEqual(serialize(replaceClauses(filter, () => true, () => null), keep), { 'customer.name': 'a' });
	});

	it('are handed over by deferredParts, relative to their prefix', () => {
		const filter = parseFilter({ '$and': [{ 'customer.name': 'b' }, { 'customer.tier': 2 }], 'customer.name': 'a', 'status': 'open' }, { defer });
		const { matched, rest } = split(filter, clause => clause.kind === 'deferred');

		assert.deepEqual(serialize(rest), { status: 'open' });
		assert.deepEqual(serialize(matched, keep), { $and: [{ 'customer.name': 'b' }, { 'customer.tier': 2 }, { 'customer.name': 'a' }] });
		assert.deepEqual(deferredParts(matched).map(({ prefix, raw }) => [prefix.raw, raw]), [['customer', { $and: [{ name: 'b' }, { tier: 2 }, { name: 'a' }] }]]);
		assert.deepEqual(deferredParts(filter).map(({ prefix, raw }) => [prefix.raw, raw]), [['customer', { $and: [{ name: 'b' }, { tier: 2 }, { name: 'a' }] }]]);
	});
});
