import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DeferredNode, DeferredPart, DeferredPartsOptions, FieldPath, FilterClause, FilterTree, Segment } from '../index.js';

import { arbFilter, arbInvalid, isSameClause } from '../../testing/index.js';
import { and, canonical, comparisons, conditionLeaves, deferredParts, equalityPins, fieldConditions, filterReads, isClauseError, mapPaths, mapValues, opaqueNodes, or, parseFilter, pathMatcher, replaceClauses, serialize, split } from '../index.js';
import { serializeFilter } from './serialize.js';

const NUM_RUNS = 300;
const defer = { match: pathMatcher(['customer'], { relation: 'within' }) };
// The internal writer: what serialize would write, deferred clauses as given, which it refuses to send.
const written = serializeFilter;
const kinds = (clauses: readonly FilterClause[]) => clauses.map(({ kind }) => kind);

/** `run()`, or `undefined` where it refuses (with a ClauseError, never anything else). */
function accepted<T>(run: () => T): T | undefined {
	try {
		return run();
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return undefined;
	}
}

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

	it('check the value as plain data of no grammar: holes, cycles, depth; any key, operators and unsafe ones alike', () => {
		const cyclic: Record<string, unknown> = {};

		cyclic['self'] = cyclic;
		// oxlint-disable-next-line no-sparse-arrays
		const sparse = [1, , 2];

		const unsafe = parseFilter({ 'customer.name': JSON.parse('{"$in": [{"__proto__": 1}], "constructor": 1}') }, { defer });
		const [part] = deferredParts(unsafe);

		assert.deepEqual(kinds(unsafe.clauses), ['deferred']);
		assert.ok(Object.hasOwn((part!.raw['name'] as { $in: object[] }).$in[0]!, '__proto__'));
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
		assert.deepEqual(written(mapPaths(filter, [{ from: '', to: 'moved' }])), { 'moved.customer.name': 'a', 'moved.status': 'open' });
		assert.deepEqual(written(replaceClauses(filter, () => true, () => null)), { 'customer.name': 'a' });
	});

	it('stay deferred in a clause replaceClauses is handed, and hold a key to its length when moved', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open' }, { defer });
		const deferred = filter.clauses[0]!;
		const replaced = replaceClauses(filter, pathMatcher(['status']), () => ({ arms: [{ clauses: [deferred], kind: 'filter' }], kind: 'logical', op: '$and' }));

		assert.deepEqual(deferredParts(replaced).map(({ prefix, raw }) => [prefix.raw, raw]), [['customer', { $and: [{ name: 'a' }, { name: 'a' }] }]]);
		const cyclic: Record<string, unknown> = {};

		cyclic['self'] = cyclic;
		const holding = (value: unknown) => () => ({ arms: [{ clauses: [{ ...deferred, value }], kind: 'filter' }], kind: 'logical', op: '$and' }) as const;

		assert.throws(() => replaceClauses(filter, pathMatcher(['status']), holding(cyclic)), { code: 'NotPlainData' });

		const [part] = deferredParts(replaceClauses(filter, pathMatcher(['status']), holding(JSON.parse('{"__proto__": 1}'))));

		assert.ok(Object.hasOwn((part!.raw['$and'] as Record<string, object>[])[1]!['name']!, '__proto__'));
		assert.throws(() => mapPaths(filter, [{ from: 'customer.name', to: `customer.${'x.'.repeat(180)}name` }]), { code: 'InvalidClause' });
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

describe('deferred clauses: spare', () => {
	const spare = { ...defer, spare: (path: FieldPath, prefix: FieldPath) => path.raw.slice(prefix.raw.length + 1) === 'id' };

	it('leave a spared clause to be read as ever, beside deferred ones, written back exactly', () => {
		const raw = { 'customer.id': { $in: ['c1', 'c2'] }, 'customer.name': { $unknownToThisSchema: 1 }, 'status': 'open' };
		const filter = parseFilter(raw, { defer: spare });
		const { matched, rest } = split(filter, clause => clause.kind === 'deferred');

		assert.deepEqual(kinds(filter.clauses), ['field', 'deferred', 'field']);
		assert.deepEqual(filter.clauses[0], parseFilter({ 'customer.id': raw['customer.id'] }).clauses[0]);
		assert.ok(isSameClause(written(filter), raw));
		assert.ok(isSameClause(serialize(rest), { 'customer.id': { $in: ['c1', 'c2'] }, 'status': 'open' }));
		assert.deepEqual(deferredParts(matched).map(({ raw: part }) => part), [{ name: { $unknownToThisSchema: 1 } }]);
		assert.deepEqual(parseFilter(raw, { defer: { ...defer, spare: () => false } }).clauses, parseFilter(raw, { defer }).clauses, 'sparing none is 2.0\'s deferral');
	});

	it('read a spared clause\'s condition as ever: operators, $not, $elemMatch, a document compared whole', () => {
		assert.throws(() => parseFilter({ 'customer.id': { $bogus: 1 } }, { defer: spare }), { code: 'UnknownOperator', path: 'customer.id.$bogus' });
		assert.throws(() => parseFilter({ 'customer.id': { $in: 1 } }, { defer: spare }), { code: 'InvalidOperand' });
		assert.throws(() => parseFilter({ 'customer.id': { $not: { $bogus: 1 } } }, { defer: spare }), { code: 'UnknownOperator' });
		assert.throws(() => parseFilter({ 'customer.id': { $eq: 1, name: 1 } }, { defer: spare }), { code: 'MixedOperators' });
		assert.deepEqual(parseFilter({ 'customer.id': { a: { $x: 1 } } }, { defer: spare }).clauses, parseFilter({ 'customer.id': { a: { $x: 1 } } }).clauses, 'a document compared whole may hold any key');
		assert.deepEqual(kinds(parseFilter({ 'customer.name': { a: { $x: 1 } } }, { defer: spare }).clauses), ['deferred'], 'as a deferred value may');
		assert.deepEqual(parseFilter({ 'customer.id': { a: 1, b: [2] } }, { defer: spare }).clauses, parseFilter({ 'customer.id': { a: 1, b: [2] } }).clauses);

		// Deferral never reaches into an element filter: what it holds is read as ever, though it names the prefix again.
		const everyPrefix = { match: () => true, spare: (path: FieldPath) => path.raw === 'customer.id' };
		const elementMatch = { 'customer.id': { $elemMatch: { 'customer.name': 'a' } } };

		assert.deepEqual(parseFilter(elementMatch, { defer: everyPrefix }).clauses, parseFilter(elementMatch).clauses);
		assert.deepEqual(conditionLeaves(parseFilter(elementMatch, { defer: everyPrefix })).map(({ path }) => path.raw), ['customer.id.customer.name']);
		assert.throws(() => parseFilter({ 'customer.id': { $elemMatch: { 'customer.name': { $bogus: 1 } } } }, { defer: everyPrefix }), { code: 'UnknownOperator' });
	});

	it('are never asked of the prefix itself, which is read as ever, nor where deferral doesn\'t reach', () => {
		const asked: string[] = [];
		const logging = { ...defer, spare: (path: FieldPath, prefix: FieldPath) => (asked.push(`${path.raw} below ${prefix.raw}`), false) };

		parseFilter({ '$and': [{ 'customer.tier': 1 }], '$or': [{ 'customer.x': 1 }], 'customer': 'c1', 'customer.name': { $not: { $eq: 1 } }, 'items': { $elemMatch: { 'customer.y': 1 } } }, { defer: logging });
		assert.deepEqual(asked, ['customer.tier below customer', 'customer.name below customer']);

		asked.length = 0;
		parseFilter({ '$and': [{ 'customer.tier': 1 }], 'customer.name': 1 }, { defer: { ...logging, through: 'top' } });
		assert.deepEqual(asked, ['customer.name below customer']);
	});

	it('are asked once per clause, of the shortest prefix matched: a spared clause is read as ever, though a longer one matches', () => {
		const asked: string[] = [];
		const logging = (spared: readonly string[]) => (path: FieldPath, prefix: FieldPath) => (asked.push(`${path.raw} below ${prefix.raw}`), spared.includes(path.raw));
		const described = (filter: FilterTree) => filter.clauses.map(clause => (clause.kind === 'deferred' ? `${clause.path.raw} below ${clause.prefix.raw}` : clause.kind));
		const raw = { 'a.b': 1, 'a.b.c': 2, 'a.x': 3 };

		assert.deepEqual(described(parseFilter(raw, { defer: { match: path => path.raw === 'a' || path.raw === 'a.b', spare: logging(['a.b.c']) } })), ['a.b below a', 'field', 'a.x below a']);
		assert.deepEqual(asked, ['a.b below a', 'a.b.c below a', 'a.x below a']);

		// A within matcher matches every path below its own: spared below `a`, a clause is never deferred below `a.b`.
		asked.length = 0;
		assert.deepEqual(described(parseFilter(raw, { defer: { match: pathMatcher(['a'], { relation: 'within' }), spare: logging(['a.b.c', 'a.x']) } })), ['a.b below a', 'field', 'field']);
		assert.deepEqual(asked, ['a.b below a', 'a.b.c below a', 'a.x below a']);
	});

	it('are handed the path as a deferred clause holds it, read without the schema, and the prefix as the schema reads it', () => {
		const handed: [boolean | undefined, boolean | undefined][] = [];
		const resolve = () => ({ isDeclared: true, kind: 'field' as const });

		parseFilter({ 'customer.id': 1 }, { defer: { ...defer, spare: (path, prefix) => (handed.push([path.isDeclared, prefix.isDeclared]), true) }, resolve });
		assert.deepEqual(handed, [[undefined, true]]);
	});

	it('answer the README\'s probe: a copy that reads spare keeps a spared clause a field clause', () => {
		const probe = (parse: typeof parseFilter) => parse({ 'p.k': 1 }, { defer: { match: () => true, spare: () => true } }).clauses[0]?.kind === 'field';

		assert.equal(probe(parseFilter), true);
		assert.equal(probe((raw, options) => parseFilter(raw, { ...options, defer: { match: options!.defer!.match } })), false, 'as a 2.0 copy, which ignores spare, reads it');
	});

	it('are handed copies of their own: nothing spare does reaches the tree', () => {
		const handed: FieldPath[] = [];
		const tamper = (path: FieldPath, prefix: FieldPath) => {
			handed.push(structuredClone(path), structuredClone(prefix));
			(path.segments as Segment[]).push({ kind: 'field', text: 'zz' });
			Object.assign(path.segments[0]!, { text: 'zz' });
			Object.assign(prefix, { raw: 'other' });
			(prefix.segments as Segment[]).length = 0;

			return false;
		};
		const [clause] = parseFilter({ 'customer.name': 1 }, { defer: { ...defer, spare: tamper } }).clauses as DeferredNode[];
		const [untouched] = parseFilter({ 'customer.name': 1 }, { defer }).clauses as DeferredNode[];

		assert.deepEqual([clause!.path, clause!.prefix], [untouched!.path, untouched!.prefix]);
		assert.deepEqual(handed, [clause!.path, clause!.prefix], 'what it was handed, before it changed it');
		assert.deepEqual(written(parseFilter({ 'customer.name': 1 }, { defer: { ...defer, spare: tamper } })), { 'customer.name': 1 });
	});

	it('are refused where they aren\'t a test of a path: a TypeError, before or while reading', () => {
		assert.throws(() => parseFilter({ 'customer.id': 1 }, { defer: { ...defer, spare: 'id' as never } }), { message: 'parseFilter: expected defer.spare to be a function, got a string', name: 'TypeError' });
		assert.throws(() => parseFilter({}, { defer: { ...defer, spare: null as never } }), { message: 'parseFilter: expected defer.spare to be a function, got null', name: 'TypeError' });
		assert.throws(() => parseFilter({}, { defer: { ...defer, spare: { id: true } as never } }), { message: 'parseFilter: expected defer.spare to be a function, got an object', name: 'TypeError' });

		for (const [answer, words] of [[undefined, 'undefined'], [1, 'a number'], ['yes', 'a string'], [{}, 'an object'], [[true], 'an array']] as const) {
			assert.throws(() => parseFilter({ 'customer.id': 1 }, { defer: { ...defer, spare: () => answer as never } }), { message: `parseFilter: expected defer.spare to return a boolean, got ${words}`, name: 'TypeError' });
		}

		assert.doesNotThrow(() => parseFilter({ status: 1 }, { defer: { ...defer, spare: () => 1 as never } }), 'asked only of a path below a prefix');
		const throwing = () => {
			throw new RangeError('spare');
		};

		assert.throws(() => parseFilter({ 'customer.id': 1 }, { defer: { ...defer, spare: throwing } }), RangeError);
	});

	it('stay in rest, where split moves the deferred clauses out of $and arms', () => {
		const filter = parseFilter({ $and: [{ 'customer.id': 'c1', 'customer.name': 'a' }, { 'customer.tier': 2 }], status: 'open' }, { defer: spare });
		const { held, matched, rest } = split(filter, clause => clause.kind === 'deferred', { through: 'and' });

		assert.deepEqual(held, []);
		assert.ok(isSameClause(serialize(rest), { $and: [{ 'customer.id': 'c1' }], status: 'open' }));
		assert.ok(isSameClause(written(matched), { 'customer.name': 'a', 'customer.tier': 2 }));
	});

	it('sparing every path is no deferral at all: the same tree, the same refusal', async () => {
		const everything = { match: () => true, spare: () => true };
		const outcome = (run: () => FilterTree): { code: string, path: string } | { tree: FilterTree } => {
			try {
				return { tree: run() };
			} catch (error) {
				if (!isClauseError(error)) throw error;
				return { code: error.code, path: error.path };
			}
		};

		await fc.assert(fc.property(fc.oneof(arbFilter(), arbInvalid().filter(({ grammar }) => grammar === 'filter').map(({ raw }) => raw)), (raw) => {
			const spared = outcome(() => parseFilter(raw, { defer: everything }));
			const plain = outcome(() => parseFilter(raw));

			if ('tree' in plain && 'tree' in spared) {
				assert.deepEqual(spared.tree.clauses, plain.tree.clauses);
				assert.ok(isSameClause(serialize(spared.tree), raw), 'exactly as given');
			} else {
				assert.deepEqual(spared, plain);
			}
		}), { numRuns: NUM_RUNS });
	});
});

describe('deferredParts: order and merge', () => {
	const two = { match: pathMatcher(['c', 'd'], { relation: 'within' }) };
	// From JSON: key order is the point here, which a literal sorted by key can't show.
	const ordered = (json: string): Record<string, unknown> => JSON.parse(json) as Record<string, unknown>;
	// Depth first: a1 b2 a3 a4 x5 b6; breadth first: a1 b6, then b2 a4 x5, then a3.
	const filter = parseFilter(ordered('{ "c.a": 1, "$and": [{ "c.b": 2, "$and": [{ "c.a": 3 }] }, { "c.a": 4, "d.x": 5 }], "c.b": 6 }'), { defer: two });
	const assertParts = (options: DeferredPartsOptions | undefined, c: string) => {
		const found = deferredParts(filter, options).map(({ prefix, raw }) => [prefix.raw, raw]);

		assert.ok(isSameClause(found, [['c', ordered(c)], ['d', { x: 5 }]]), `${JSON.stringify(options)}: ${JSON.stringify(found)}`);
	};

	it('keep 2.0\'s parts by default: depth first, every clause under $and once a key repeats', () => {
		const expected = '{ "$and": [{ "a": 1 }, { "b": 2 }, { "a": 3 }, { "a": 4 }, { "b": 6 }] }';

		assertParts(undefined, expected);
		assertParts({}, expected);
		assertParts({ merge: 'and', order: 'depth' }, expected);
	});

	it('meet the clauses breadth first through $and, and keep the first on a key plain', () => {
		assertParts({ order: 'breadth' }, '{ "$and": [{ "a": 1 }, { "b": 6 }, { "b": 2 }, { "a": 4 }, { "a": 3 }] }');
		assertParts({ merge: 'firstPlain' }, '{ "a": 1, "b": 2, "$and": [{ "a": 3 }, { "a": 4 }, { "b": 6 }] }');
		assertParts({ merge: 'firstPlain', order: 'breadth' }, '{ "a": 1, "b": 6, "$and": [{ "b": 2 }, { "a": 4 }, { "a": 3 }] }');

		const [part] = deferredParts(filter, { merge: 'firstPlain', order: 'breadth' });

		assert.ok(isSameClause(serialize(parseFilter(part!.raw)), part!.raw), 'a part a parse reads back exactly');
	});

	it('put the $and of repeats where the first repeat was met, and write distinct keys alike either way', () => {
		const later = parseFilter({ '$and': [{ 'c.a': 3 }], 'c.a': 1, 'c.b': 2, 'c.z': 4 }, { defer: two });

		assert.ok(isSameClause(deferredParts(later, { merge: 'firstPlain' })[0]!.raw, ordered('{ "a": 3, "$and": [{ "a": 1 }], "b": 2, "z": 4 }')));
		assert.ok(isSameClause(deferredParts(later, { merge: 'firstPlain', order: 'breadth' })[0]!.raw, ordered('{ "a": 1, "b": 2, "z": 4, "$and": [{ "a": 3 }] }')));

		const distinct = parseFilter({ '$and': [{ 'c.b': 2 }], 'c.a': 1 }, { defer: two });

		for (const order of ['breadth', 'depth'] as const) {
			assert.ok(isSameClause(deferredParts(distinct, { merge: 'firstPlain', order }), deferredParts(distinct, { order })));
		}
		assert.ok(isSameClause(deferredParts(distinct, { order: 'breadth' })[0]!.raw, { a: 1, b: 2 }));
		assert.ok(isSameClause(deferredParts(distinct)[0]!.raw, ordered('{ "b": 2, "a": 1 }')));
	});

	it('hand out the tree\'s own values, by identity', () => {
		const tree = parseFilter({ '$and': [{ 'c.a': { $in: [1] } }], 'c.a': { $in: [2] } }, { defer: two });
		const [inArm, atTop] = (tree.clauses.flatMap(clause => (clause.kind === 'logical' ? clause.arms[0]!.clauses : [clause])) as DeferredNode[]).map(({ value }) => value);
		const part = deferredParts(tree, { merge: 'firstPlain', order: 'breadth' })[0]!.raw as { $and: { a: unknown }[], a: unknown };

		assert.equal(part.a, atTop);
		assert.equal(part.$and[0]!.a, inArm);
	});

	it('check no depth: with breadth and firstPlain no clause sits deeper in its part than in the filter', () => {
		const deep = (levels: number): unknown => (levels === 0 ? 1 : { a: deep(levels - 1) });
		// 199 levels is the deepest a value at a filter's top may go, 197 in an $and arm.
		const tree = parseFilter({ '$and': [{ 'c.a': 1 }], 'c.a': deep(199) }, { defer: two });

		assert.throws(() => parseFilter(deferredParts(tree)[0]!.raw), { code: 'NestingDepth' }, 'every clause under $and, two levels deeper');
		assert.throws(() => parseFilter(deferredParts(tree, { merge: 'firstPlain' })[0]!.raw), { code: 'NestingDepth' }, 'depth first meets the arm\'s first');
		assert.doesNotThrow(() => parseFilter(deferredParts(tree, { merge: 'firstPlain', order: 'breadth' })[0]!.raw));
	});

	it('are refused where the options aren\'t its: a TypeError', () => {
		assert.throws(() => deferredParts(filter, null as never), { message: 'deferredParts: expected options as an object, got null', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, 'breadth' as never), { message: 'deferredParts: expected options as an object, got a string', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, [] as never), { message: 'deferredParts: expected options as an object, got an array', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, { order: 'wide' } as never), { message: 'deferredParts: expected an order of \'depth\' or \'breadth\', got a string', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, { merge: 'or' } as never), { message: 'deferredParts: expected a merge of \'and\' or \'firstPlain\', got a string', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, { merge: null } as never), { message: 'deferredParts: expected a merge of \'and\' or \'firstPlain\', got null', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, { merge: { and: true } } as never), { message: 'deferredParts: expected a merge of \'and\' or \'firstPlain\', got an object', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, { order: () => 'breadth' } as never), { message: 'deferredParts: expected an order of \'depth\' or \'breadth\', got a function', name: 'TypeError' });
		assert.throws(() => deferredParts(filter, (() => ({})) as never), { message: 'deferredParts: expected options as an object, got a function', name: 'TypeError' });
		// 2.0.1 took no options and ignored a second argument: a map's index is now refused.
		assert.throws(() => [filter].map(deferredParts as (tree: FilterTree, index: number) => DeferredPart[]), { message: 'deferredParts: expected options as an object, got a number', name: 'TypeError' });
		assert.deepEqual(deferredParts(filter, { unknown: true } as never), deferredParts(filter), 'an object naming neither reads as the defaults');
		assert.throws(() => deferredParts({ clauses: [], kind: 'filter' } as never, { order: 'breadth' }), { name: 'TypeError' }, 'a tree first');
	});

	describe('fuzzed, on filters deferring two prefixes', () => {
		const paths = ['c', 'c.a', 'c.b', 'c.a.x', 'd.x', 'd.y', 'status'].map(path => ({ kind: 'field' as const, path }));
		// $and nested deep over a few keys, so a key repeats across arms and levels.
		const nested = (depth: number): fc.Arbitrary<Record<string, unknown>> => fc.uniqueArray(fc.oneof(
			{ arbitrary: fc.tuple(fc.constantFrom('c', 'c.a', 'c.b', 'd.x', 'status'), fc.oneof(fc.nat(3), fc.constant({ $gt: 1 }), fc.constant({ $in: [1, 2] }))), weight: 4 },
			...(depth < 3 ? [{ arbitrary: fc.tuple(fc.constantFrom('$and', '$and', '$or'), fc.array(nested(depth + 1), { maxLength: 3, minLength: 1 })), weight: 2 }] : [])
		), { maxLength: 4, selector: ([key]) => key }).map(entries => Object.fromEntries(entries) as Record<string, unknown>);
		const filters = fc.oneof(arbFilter({ paths }), nested(0)).map(raw => accepted(() => parseFilter(raw, { defer: two }))).filter((tree): tree is FilterTree => tree !== undefined);
		const every = [{}, { order: 'breadth' }, { merge: 'firstPlain' }, { merge: 'firstPlain', order: 'breadth' }] as const;
		const entriesOf = (raw: Record<string, unknown>) => Object.entries(raw).flatMap(([key, value]) => (key === '$and' ? (value as Record<string, unknown>[]).flatMap(arm => Object.entries(arm)) : [[key, value] as const]));

		it('hold the same clauses each way: the same prefixes, each with the same keys and values', async () => {
			await fc.assert(fc.property(filters, (tree) => {
				const sorted = (parts: DeferredPart[]) => parts.map(({ prefix, raw }) => [prefix.raw, entriesOf(raw).map(entry => JSON.stringify(entry)).sort()] as const).sort(([a], [b]) => (a < b ? -1 : 1));
				const ways = every.map(options => sorted(deferredParts(tree, options)));

				for (const way of ways.slice(1)) assert.deepEqual(way, ways[0]);
			}), { numRuns: NUM_RUNS });
		});

		it('read through split: depth first, matched gives the filter\'s parts; breadth first is the filter\'s to ask', async () => {
			await fc.assert(fc.property(filters, (tree) => {
				const parts = accepted(() => split(tree, clause => clause.kind === 'deferred', { through: 'and' }));

				if (!parts) return;
				for (const merge of ['and', 'firstPlain'] as const) {
					assert.ok(isSameClause(deferredParts(parts.matched, { merge }), deferredParts(tree, { merge })), 'matched keeps the depth-first order');
					// matched holds its clauses at one level: both orders meet them alike.
					assert.ok(isSameClause(deferredParts(parts.matched, { merge, order: 'breadth' }), deferredParts(parts.matched, { merge })));
				}
				assert.deepEqual(deferredParts(parts.rest), [], 'rest holds none');
			}), { numRuns: NUM_RUNS });
		});

		it('with breadth and firstPlain, write the first clause met on each key plain, and nest no deeper than the filter', async () => {
			await fc.assert(fc.property(filters, (tree) => {
				for (const { raw } of deferredParts(tree, { merge: 'firstPlain', order: 'breadth' })) {
					for (const arm of (raw['$and'] ?? []) as Record<string, unknown>[]) {
						assert.equal(Object.keys(arm).length, 1);
						assert.ok(Object.hasOwn(raw, Object.keys(arm)[0]!), 'a repeat of a plain key');
					}

					try {
						parseFilter(raw);
					} catch (error) {
						assert.ok(isClauseError(error) && error.code !== 'NestingDepth', String(error));
					}
				}
			}), { numRuns: NUM_RUNS });
		});
	});
});
