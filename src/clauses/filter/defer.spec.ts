import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FilterClause } from '../index.js';

import { serializeFilter } from './serialize.js';
import { and, or, canonical, comparisons, conditionLeaves, deferredParts, equalityPins, fieldConditions, filterReads, mapPaths, mapValues, opaqueNodes, parseFilter, pathMatcher, replaceClauses, serialize, split } from '../index.js';

const defer = { match: pathMatcher(['customer'], { relation: 'within' }) };
// The internal writer: what serialize would write, deferred clauses as given, which it refuses to send.
const written = serializeFilter;
const kinds = (clauses: readonly FilterClause[]) => clauses.map(({ kind }) => kind);

describe('deferred clauses', () => {
	it('keep a clause below a deferred prefix unread, written back exactly', () => {
		const raw = { 'customer.name': { $regex: '^a', $unknownToThisSchema: 1 }, 'customer.tags.0': { $deep: { $deeper: 1 } }, 'status': 'open' };
		const filter = parseFilter(raw, { defer });

		assert.deepEqual(kinds(filter.clauses), ['deferred', 'deferred', 'field']);
		assert.deepEqual(written(filter), raw);
		assert.deepEqual(written(canonical(filter)), raw);
		assert.deepEqual(filter.clauses[0]!.kind === 'deferred' && filter.clauses[0]!.value, raw['customer.name']);
		assert.notEqual(filter.clauses[0]!.kind === 'deferred' && filter.clauses[0]!.value, raw['customer.name'], 'a copy: the tree\'s own');
	});

	it('are refused by serialize: unread, they are no clause to send', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });

		assert.throws(() => serialize(filter), { code: 'TransformRefused' });
		assert.throws(() => serialize(and(filter, parseFilter({ b: 1 }))), { code: 'TransformRefused' });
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
		assert.equal(reads.isWholeRow, false);
	});

	it('are left alone by mapValues and replaceClauses; mapPaths moves their key whole', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });

		assert.deepEqual(written(mapValues(filter, () => true, () => 'changed')), { 'customer.name': 'a', 'status': 'changed' });
		assert.deepEqual(written(mapPaths(filter, path => `moved.${path.raw}`)), { 'moved.customer.name': 'a', 'moved.status': 'open' });
		assert.deepEqual(written(replaceClauses(filter, () => true, () => null)), { 'customer.name': 'a' });
	});

	it('stay deferred in a clause replaceClauses is handed, and hold a key to its length when moved', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });
		const deferred = filter.clauses[0]!;
		const replaced = replaceClauses(filter, pathMatcher(['status']), () => ({ arms: [{ clauses: [deferred], kind: 'filter' }], kind: 'logical', op: '$and' }));

		assert.deepEqual(deferredParts(replaced).map(({ prefix, raw }) => [prefix.raw, raw]), [['customer', { $and: [{ name: 'a' }, { name: 'a' }] }]]);
		assert.throws(() => replaceClauses(filter, pathMatcher(['status']), () => ({ ...deferred, value: JSON.parse('{"__proto__": 1}') })), { code: 'UnsafeKey' });
		assert.throws(() => mapPaths(filter, path => (path.raw === 'customer.name' ? `customer.${'x.'.repeat(180)}name` : undefined)), { code: 'InvalidClause' });
	});

	it('are refused where deferral doesn\'t reach: inside $or, $nor, $not or $elemMatch', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });
		const deferred = filter.clauses[0]!;
		const inOr = { arms: [{ clauses: [deferred], kind: 'filter' }, { clauses: [], kind: 'filter' }], kind: 'logical', op: '$or' } as const;
		const inElemMatch = { condition: { kind: 'operators', ops: [{ match: { filter: { clauses: [deferred], kind: 'filter' }, kind: 'filter' }, op: '$elemMatch' }] }, kind: 'field', path: filter.clauses[1]!.kind === 'field' ? filter.clauses[1]!.path : undefined } as never;

		assert.throws(() => replaceClauses(filter, pathMatcher(['status']), () => inOr as never), { code: 'TransformRefused' });
		assert.throws(() => replaceClauses(filter, pathMatcher(['status']), () => inElemMatch), { code: 'TransformRefused' });
		assert.throws(() => serialize(or(filter, parseFilter({ b: 1 }))), { code: 'TransformRefused' }, 'serialize sees one in an $or arm');
	});

	it('are handed over by deferredParts, relative to their prefix', () => {
		const filter = parseFilter({ '$and': [{ 'customer.name': 'b' }, { 'customer.tier': 2 }], 'customer.name': 'a', 'status': 'open' }, { defer });
		const { matched, rest } = split(filter, clause => clause.kind === 'deferred');

		assert.deepEqual(serialize(rest), { status: 'open' });
		assert.deepEqual(written(matched), { $and: [{ 'customer.name': 'b' }, { 'customer.tier': 2 }, { 'customer.name': 'a' }] });
		assert.deepEqual(deferredParts(matched).map(({ prefix, raw }) => [prefix.raw, raw]), [['customer', { $and: [{ name: 'b' }, { tier: 2 }, { name: 'a' }] }]]);
		assert.deepEqual(deferredParts(filter).map(({ prefix, raw }) => [prefix.raw, raw]), [['customer', { $and: [{ name: 'b' }, { tier: 2 }, { name: 'a' }] }]]);
	});
});
