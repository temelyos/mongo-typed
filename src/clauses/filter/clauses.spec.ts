/* eslint-disable perfectionist/sort-objects -- The walk's order is the filter's key order: filters here are written in the order under test. */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FieldPath } from '../path.js';
import type { FilterClause, FilterTree } from './nodes.js';

import { arbExpression, arbFilter } from '../../testing/index.js';
import { and, ClauseAt, clauseReads, fieldConditions, filterClauses, filterReads, isArrayFilterNode, isClauseError, mapPaths, mapValues, opaqueNodes, or, parseArrayFilters, parseFilter, parseUpdate, pathMatcher, replaceClauses, withoutOperator } from '../index.js';
import { isFieldOperator } from '../operators/filter.js';
import { isPlainObject, ownEntries } from '../shared/objects.js';
import { DbRefKeys, holdsDbRefKeys } from '../shared/values.js';

/** Each entry as `[kind, key or path, logical steps, base]`: what a reader of the walk sees. */
function sites(entries: readonly ClauseAt[]): [string, string, string, string?][] {
	return entries.map((at) => {
		const key = at.kind === 'field' || at.kind === 'deferred' ? at.path.raw : at.kind === 'expr' ? '$expr' : at.clause.op;
		const site: [string, string, string, string?] = [at.kind, key, at.context.logical.join('/')];

		if (at.base) site.push(at.base.raw);

		return site;
	});
}

const logicalOps: ReadonlySet<string> = new Set(['$and', '$nor', '$or']);

function conditionOrder(value: unknown, path: string): string[] {
	if (!isPlainObject(value) || holdsDbRefKeys(value) || !Object.keys(value).some(key => key.startsWith('$'))) return [];

	return ownEntries(value).flatMap(([op, operand]) => {
		switch (op) {
			case '$all': return (operand as unknown[]).flatMap(item => (isPlainObject(item) && Object.keys(item)[0] === '$elemMatch' ? elementOrder(item['$elemMatch'], path) : []));
			case '$elemMatch': return elementOrder(operand, path);
			case '$not': return conditionOrder(operand, path);
			default: return [];
		}
	});
}

function elementOrder(value: unknown, path: string): string[] {
	const keys = Object.keys(value as object);

	if (keys.some(key => DbRefKeys.has(key))) return keyOrder(value as Record<string, unknown>, path, true);
	if (keys.some(isFieldOperator)) return conditionOrder(value, path);

	return keyOrder(value as Record<string, unknown>, path);
}

/** The base and key as a walk joins them: a key `''` below a base names the base (`joinFieldPaths`). */
function joined(base: string | undefined, key: string): string {
	// A field named '' is a segment of its own: below one, or named one, the path spells it.
	return base === undefined ? key : `${base}.${key}`;
}

/**
 * The clause keys of `raw` in the order a reader of the plain filter meets them, each before what it holds: the
 * oracle of `filterClauses`' order, read from the plain object, not the tree. A field's key is its path from the root.
 */
function keyOrder(raw: Record<string, unknown>, base?: string, isDbRef = false): string[] {
	const order: string[] = [];

	for (const [key, value] of ownEntries(raw)) {
		if (logicalOps.has(key)) {
			order.push(key);
			for (const arm of value as Record<string, unknown>[]) order.push(...keyOrder(arm, base));
		} else if (key.startsWith('$') && !(isDbRef && DbRefKeys.has(key))) {
			order.push(key);
		} else {
			const path = joined(base, key);

			order.push(path);
			if (!(isDbRef && DbRefKeys.has(key))) order.push(...conditionOrder(value, path));
		}
	}

	return order;
}

const ordered = (entries: readonly ClauseAt[]) => sites(entries).map(([, key]) => key);

describe('filterClauses()', () => {
	it('lists every clause in the filter\'s key order, each before what it holds', () => {
		const filter = parseFilter({
			'$comment': 'c',
			'status': 'open',
			'$or': [{ a: 1 }, { $expr: { $eq: ['$b', 1] } }],
			'lines': { $elemMatch: { $comment: 'e', qty: { $gt: 1 }, $jsonSchema: { required: ['sku'] } } },
			'$where': 'this.total > 1',
			'$nor': [{ $and: [{ c: 2 }, { $expr: { $gt: ['$d', 0] } }] }],
			'total.amount': { $gte: 1 },
			'$sampleRate': 0.5
		});

		assert.deepEqual(sites(filterClauses(filter)), [
			['operator', '$comment', ''],
			['field', 'status', ''],
			['logical', '$or', ''],
			['field', 'a', 'or'],
			['expr', '$expr', 'or'],
			['field', 'lines', ''],
			['operator', '$comment', 'elemMatch', 'lines'],
			['field', 'lines.qty', 'elemMatch', 'lines'],
			['operator', '$jsonSchema', 'elemMatch', 'lines'],
			['operator', '$where', ''],
			['logical', '$nor', ''],
			['logical', '$and', 'nor'],
			['field', 'c', 'nor/and'],
			['expr', '$expr', 'nor/and'],
			['field', 'total.amount', ''],
			['operator', '$sampleRate', '']
		]);
		assert.deepEqual(sites(filterClauses(parseFilter({ $text: { $search: 'x' }, name: 'n' }))), [['operator', '$text', ''], ['field', 'name', '']]);
	});

	it('gives the tree\'s own nodes, by identity', () => {
		const filter = parseFilter({ $or: [{ a: 1 }], lines: { $elemMatch: { qty: 1 } } });
		const [or, a, lines, qty] = filterClauses(filter);
		const orClause = filter.clauses[0] as Extract<FilterClause, { kind: 'logical' }>;

		assert.equal(or!.clause, orClause);
		assert.equal(a!.clause, orClause.arms[0]!.clauses[0]);
		assert.equal(lines!.clause, filter.clauses[1]);
		assert.equal(qty!.kind === 'field' && qty!.clause.condition, fieldConditions(filter)[2]!.condition);
	});

	it('walks element filters below $not, $elemMatch in both forms, and $all, each read below its field', () => {
		assert.deepEqual(sites(filterClauses(parseFilter({ tags: { $not: { $elemMatch: { x: 1, $or: [{ y: 2 }] } } } }))), [
			['field', 'tags', ''],
			['field', 'tags.x', 'not/elemMatch', 'tags'],
			['logical', '$or', 'not/elemMatch', 'tags'],
			['field', 'tags.y', 'not/elemMatch/or', 'tags']
		]);
		// The condition form holds no clause; an element filter inside it is read below the same field.
		assert.deepEqual(sites(filterClauses(parseFilter({ m: { $elemMatch: { $gt: 1, $lt: 5 } } }))), [['field', 'm', '']]);
		assert.deepEqual(sites(filterClauses(parseFilter({ m: { $elemMatch: { $elemMatch: { x: 1 } } } }))), [
			['field', 'm', ''],
			['field', 'm.x', 'elemMatch/elemMatch', 'm']
		]);
		assert.deepEqual(sites(filterClauses(parseFilter({ lines: { $all: [{ $elemMatch: { sku: 'a' } }, { $elemMatch: { qty: { $elemMatch: { n: 1 } } } }] }, z: 1 }))), [
			['field', 'lines', ''],
			['field', 'lines.sku', 'elemMatch', 'lines'],
			['field', 'lines.qty', 'elemMatch', 'lines'],
			['field', 'lines.qty.n', 'elemMatch/elemMatch', 'lines.qty'],
			['field', 'z', '']
		]);
		// A DBRef's keys inside $elemMatch are the element's fields.
		assert.deepEqual(ordered(filterClauses(parseFilter({ refs: { $elemMatch: JSON.parse('{"$ref": "users", "$id": 1, "x": 2}') } }))), keyOrder({ refs: { $elemMatch: JSON.parse('{"$ref": "users", "$id": 1, "x": 2}') } }));
	});

	it('meets no $expr, $where, $text or $sampleRate inside $elemMatch: the grammar refuses them there', () => {
		for (const op of ['$expr', '$where', '$text', '$sampleRate']) {
			const operand = op === '$expr' ? { $eq: ['$a', 1] } : op === '$text' ? { $search: 'x' } : op === '$sampleRate' ? 0.5 : 'true';

			assert.throws(() => parseFilter({ lines: { $elemMatch: { [op]: operand } } }), { code: 'InvalidClause' }, op);
		}
	});

	it('passes over the arms of $or and $nor with through: \'and\', listing the clause', () => {
		const filter = parseFilter({ $and: [{ a: 1 }, { $or: [{ b: 1 }] }], $nor: [{ c: 1 }], d: { $elemMatch: { $or: [{ e: 1 }], f: 1 } } });

		assert.deepEqual(sites(filterClauses(filter, { through: 'and' })), [
			['logical', '$and', ''],
			['field', 'a', 'and'],
			['logical', '$or', 'and'],
			['logical', '$nor', ''],
			['field', 'd', ''],
			['logical', '$or', 'elemMatch', 'd'],
			['field', 'd.f', 'elemMatch', 'd']
		]);
	});

	it('lists a deferred clause at its place, with its path from the root', () => {
		const filter = parseFilter({ 'customer.name': 'a', 'status': 'open', '$and': [{ 'customer.id': { $in: [1] } }] }, { defer: { match: pathMatcher(['customer'], { relation: 'within' }) } });

		assert.deepEqual(sites(filterClauses(filter)), [
			['deferred', 'customer.name', ''],
			['field', 'status', ''],
			['logical', '$and', ''],
			['deferred', 'customer.id', 'and']
		]);
	});

	it('walks an array filter as its filter, its paths starting with its identifier', () => {
		const [entry] = parseArrayFilters([{ 'l.qty': { $gt: 1 }, '$or': [{ 'l.sku': 'a' }, { l: { $elemMatch: { x: 1 } } }] }]);

		assert.ok(isArrayFilterNode(entry));
		assert.deepEqual(sites(filterClauses(entry)), [
			['field', 'l.qty', ''],
			['logical', '$or', ''],
			['field', 'l.sku', 'or'],
			['field', 'l', 'or'],
			['field', 'l.x', 'or/elemMatch', 'l']
		]);

		const update = parseUpdate({ $set: { 'lines.$[l].qty': 2 } }, { arrayFilters: [{ 'l.sku': 'a' }] });

		assert.ok(update.form === 'operators' && isArrayFilterNode(update.arrayFilters[0]));
		assert.deepEqual(sites(filterClauses(update.arrayFilters[0])), [['field', 'l.sku', '']]);
	});

	it('narrows the clause and its path by kind', () => {
		const found: string[] = [];

		for (const at of filterClauses(parseFilter({ $comment: 'c', $expr: { $eq: ['$a', 1] }, $or: [{ b: 1 }], c: 2 }))) {
			switch (at.kind) {
				case 'deferred':
				case 'field': {
					const path: FieldPath = at.path;
					const value: unknown = at.clause.kind === 'field' ? at.clause.condition : at.clause.value;

					found.push(`${path.raw}=${JSON.stringify(value)}`);
					break;
				}
				case 'expr':
					found.push(at.clause.expression.kind);
					break;
				case 'logical':
					found.push(`${at.clause.op}:${at.clause.arms.length}`);
					break;
				case 'operator':
					found.push(at.clause.op);
					break;
			}
		}

		assert.deepEqual(found, ['$comment', 'operator', '$or:1', 'b={"kind":"equals","value":1}', 'c={"kind":"equals","value":2}']);
	});

	it('refuses anything but a parsed filter or array filter', () => {
		const filter = parseFilter({ lines: { $elemMatch: { qty: 1 } } });

		assert.throws(() => filterClauses({ a: 1 } as never), { message: /^filterClauses: expected a parsed filter or array filter tree, got an unbranded object/, name: 'TypeError' });
		assert.throws(() => filterClauses({ ...filter }), { name: 'TypeError' });
		assert.throws(() => filterClauses(parseUpdate({ $set: { a: 1 } }) as never), { message: /got a parsed update tree/, name: 'TypeError' });
	});
});

describe('clauseReads()', () => {
	it('reads one $expr of a parsed filter, wherever it sits, as a parse of it alone reads it', () => {
		const raw = { $expr: { $gt: ['$total', { $getField: { $concat: ['a', '$b'] } }] } };
		const filter = parseFilter({ a: 1, $or: [{ c: 1 }, { $and: [raw] }] });
		const entries = filterClauses(filter);
		const read = clauseReads(entries.find(at => at.kind === 'expr')!);

		assert.deepEqual(read, filterReads(parseFilter(raw)));
		assert.deepEqual(read.paths.map(({ raw: path }) => path), ['total', 'b', ''], 'a computed $getField name reads the whole row');
		assert.ok(read.isUncheckable);
		assert.ok(read.isByName);
		assert.ok(!clauseReads(entries[0]!).isUncheckable, 'the field beside it reads no $expr');
	});

	it('reads a field with its element filters, a logical clause with its arms, an opaque or deferred clause alone', () => {
		const filter = parseFilter({ 'x': 1, '$or': [{ a: 1 }, { $expr: { $eq: ['$$ROOT', null] } }], 'lines': { $elemMatch: { qty: 1, $jsonSchema: {} } }, '$where': 'true', 'customer.name': 'n' }, { defer: { match: pathMatcher(['customer'], { relation: 'within' }) } });
		const [, or, , , lines, , , where, customer] = filterClauses(filter);
		const paths = (at: ClauseAt) => clauseReads(at).paths.map(({ raw }) => raw);

		assert.deepEqual(paths(or!), ['a', '']);
		assert.ok(clauseReads(or!).isWholeRow);
		assert.deepEqual(paths(lines!), ['lines', 'lines.qty', '']);
		assert.deepEqual(clauseReads(lines!).opaque.map(clause => clause.kind === 'operator' && clause.op), ['$jsonSchema']);
		assert.deepEqual(clauseReads(where!), { isByName: false, isRebound: false, isUncheckable: false, isWholeRow: true, opaque: [where!.clause], paths: [{ field: '', raw: '', segments: [] }] });
		assert.deepEqual(clauseReads(customer!).opaque, [customer!.clause]);
		assert.deepEqual(paths(customer!), ['customer.name']);
	});

	it('reads a clause inside an element filter at its place, and every arm of a clause through: \'and\' listed', () => {
		const filter = parseFilter({ $or: [{ b: 1 }], lines: { $elemMatch: { qty: { $gt: 1 } } } });
		const [, , , qty] = filterClauses(filter);
		const [or] = filterClauses(filter, { through: 'and' });

		assert.deepEqual(clauseReads(qty!).paths.map(({ raw }) => raw), ['lines.qty']);
		assert.deepEqual(clauseReads(or!).paths.map(({ raw }) => raw), ['b']);
	});

	it('reads each place of a node a transform shares by its own entry, and an array filter\'s entries', () => {
		const inner = parseFilter({ a: { $elemMatch: { b: 1 } } });
		const shared = filterClauses(and(inner, inner)).filter(at => at.clause === inner.clauses[0]);
		const [entry] = parseArrayFilters([{ 'e.qty': 1, 'e.sku': 'a' }]);

		assert.equal(shared.length, 2);
		assert.deepEqual(shared.map(at => clauseReads(at).paths.map(({ raw }) => raw)), [['a', 'a.b'], ['a', 'a.b']]);
		assert.ok(isArrayFilterNode(entry));
		assert.deepEqual(clauseReads(filterClauses(entry)[1]!).paths.map(({ raw }) => raw), ['e.sku']);
	});

	it('refuses anything but an entry filterClauses gave', () => {
		const [at] = filterClauses(parseFilter({ a: 1 }));

		assert.throws(() => clauseReads({ ...at! }), { message: 'clauseReads: expected an entry filterClauses gave, got an entry it didn\'t give (one built, spread or copied, or given by another copy of mongo-typed)', name: 'TypeError' });
		assert.throws(() => clauseReads(null as never), { message: 'clauseReads: expected an entry filterClauses gave, got null', name: 'TypeError' });
		assert.throws(() => clauseReads('a' as never), { message: 'clauseReads: expected an entry filterClauses gave, got a string', name: 'TypeError' });
	});

	it('leaves filterReads as it was: a filter alone, so it maps over a list of filters', () => {
		const filters = [parseFilter({ a: 1 }), parseFilter({ $expr: { $eq: ['$b', 1] } })];

		assert.deepEqual(filters.map(filterReads).map(read => read.paths.map(({ raw }) => raw)), [['a'], ['b']]);
	});
});

/**
 * Filters dense in element filters: `$elemMatch` in both forms, nested, inside `$all` and `$not`, below logical arms,
 * with the opaque clauses an element filter may hold.
 */
const arbElementFilter = fc.letrec<{ condition: unknown, element: unknown, filter: Record<string, unknown> }>(tie => ({
	condition: fc.oneof(
		{ depthSize: 'small', maxDepth: 4 },
		fc.constantFrom(1, 'x', null, { $gt: 1 }),
		tie('element').map(element => ({ $elemMatch: element })),
		fc.array(tie('filter'), { maxLength: 2, minLength: 1 }).map(filters => ({ $all: filters.map(filter => ({ $elemMatch: filter })) })),
		tie('element').map(element => ({ $not: { $elemMatch: element } }))
	),
	element: fc.oneof(
		{ depthSize: 'small', maxDepth: 4 },
		fc.constantFrom({ $gte: 1, $lt: 5 }, { $exists: true }),
		tie('filter'),
		tie('element').map(element => ({ $elemMatch: element }))
	),
	filter: fc.uniqueArray(fc.oneof(
		{ depthSize: 'small', maxDepth: 4 },
		fc.tuple(fc.constantFrom('a', 'b.c', 'lines', ''), tie('condition')),
		fc.tuple(fc.constantFrom('$comment', '$jsonSchema'), fc.constant({})),
		fc.tuple(fc.constantFrom('$and', '$nor', '$or'), fc.array(tie('filter'), { maxLength: 2, minLength: 1 }))
	), { maxLength: 3, minLength: 1, selector: ([key]) => key }).map(entries => Object.fromEntries(entries))
})).filter;

describe('filterClauses() over generated filters', () => {
	const options = { numRuns: 1000 };
	const accepted = <TTree>(read: () => TTree): TTree | undefined => {
		try {
			return read();
		} catch (error) {
			if (isClauseError(error)) return undefined;
			throw error;
		}
	};
	const parsed = (raw: unknown): FilterTree | undefined => accepted(() => parseFilter(raw));
	const isOpaque = (at: ClauseAt): boolean => (at.kind === 'operator' && at.clause.op !== '$comment' && at.clause.op !== '$sampleRate') || at.kind === 'deferred' || (at.kind === 'expr' && clauseReads(at).isUncheckable);
	/** Each entry read alone gives, together, what `filterReads` reads of the whole. */
	const readsAdd = (filter: FilterTree): void => {
		const whole = filterReads(filter);
		const each = filterClauses(filter).map(clauseReads);

		assert.deepEqual(new Set(each.flatMap(read => read.paths.map(({ raw }) => raw))), new Set(whole.paths.map(({ raw }) => raw)));
		assert.deepEqual(new Set(each.flatMap(read => read.opaque)), new Set(whole.opaque));
		for (const flag of ['isByName', 'isRebound', 'isUncheckable', 'isWholeRow'] as const) assert.equal(each.some(read => read[flag]), whole[flag], flag);
	};
	const holds = (filter: FilterTree): void => {
		for (const through of ['all', 'and'] as const) {
			const fields = filterClauses(filter, { through }).filter(at => at.kind === 'field');
			const conditions = fieldConditions(filter, { through });

			assert.equal(fields.length, conditions.length);
			for (const [index, at] of fields.entries()) {
				assert.equal(at.clause.condition, conditions[index]!.condition);
				assert.equal(at.path.raw, conditions[index]!.path.raw);
				assert.deepEqual(at.context, conditions[index]!.context);
			}
		}

		assert.deepEqual(filterClauses(filter).filter(isOpaque).map(at => at.clause), opaqueNodes(filter));
		readsAdd(filter);
	};
	const other = parseFilter({ z: { $elemMatch: { y: 1 } } });
	/** `filter` through each transform that takes it; one a transform refuses is passed over. */
	const transformed = (filter: FilterTree): FilterTree[] => [
		mapValues(filter, () => true, ({ value }) => (typeof value === 'string' ? `${value}!` : value)),
		accepted(() => withoutOperator(filter, ['$comment', '$jsonSchema', '$where'])),
		accepted(() => mapPaths(filter, [{ from: '', to: 'doc' }])),
		accepted(() => and(filter, other)),
		accepted(() => or(filter, other)),
		accepted(() => replaceClauses(filter, () => true, clause => ({ ...clause })))
	].filter(tree => tree !== undefined);

	it('lists fieldConditions\' entries and opaqueNodes\' clauses in their order, and reads by entry what filterReads reads', async () => {
		await fc.assert(fc.property(fc.oneof(arbFilter(), arbElementFilter), (raw) => {
			const filter = parsed(raw);

			if (filter) holds(filter);
		}), options);
	});

	it('lists every clause in the plain filter\'s key order', async () => {
		await fc.assert(fc.property(fc.oneof(arbFilter(), arbElementFilter), (raw) => {
			const filter = parsed(raw);

			if (filter) assert.deepEqual(ordered(filterClauses(filter)), keyOrder(raw));
		}), options);
	});

	it('draws element filters, nested, in most of the targeted filters', async () => {
		const drawn = (await fc.sample(arbElementFilter, { numRuns: 500, seed: 1 })).map(parsed).filter(filter => filter !== undefined);
		const nested = drawn.filter(filter => filterClauses(filter).some(at => at.context.logical.filter(step => step === 'elemMatch').length >= 2));

		assert.ok(drawn.length >= 450, `${drawn.length} of 500 parsed`);
		assert.ok(nested.length >= 150, `${nested.length} nest one element filter in another`);
	});

	it('holds with $expr inside logical arms', async () => {
		await fc.assert(fc.property(arbFilter({ maxDepth: 1 }), arbExpression({ maxDepth: 2 }), fc.constantFrom('$and', '$or', '$nor'), (raw, expression, op) => {
			const wrapped = { [op]: [raw, { $expr: expression }] };
			const filter = parsed(wrapped);

			if (!filter) return;
			holds(filter);
			assert.deepEqual(ordered(filterClauses(filter)), keyOrder(wrapped));
		}), options);
	});

	it('reads every entry of a transformed tree, together what filterReads reads', async () => {
		await fc.assert(fc.property(fc.oneof(arbFilter(), arbElementFilter), (raw) => {
			const filter = parsed(raw);

			if (!filter) return;
			for (const tree of transformed(filter)) readsAdd(tree);
		}), { numRuns: 300 });
	});
});
