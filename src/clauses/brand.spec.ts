import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { ClauseTree } from './index.js';

import { and, canonical, comparisons, conditionLeaves, deferredParts, documentValues, equalityPins, fieldConditions, filterReads, flatten, isArrayFilterNode, isClauseTree, isDocumentTree, isExpressionTree, isFilterTree, isProjectionTree, isUpdateTree, mapPaths, mapValues, mapValuesAsync, mergeProjections, moveEntry, narrowProjection, opaqueNodes, or, parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, pathMatcher, pinnedId, projectionOf, projectionReads, reads, removeEntries, removeFromProjection, replaceClauses, serialize, serializeArrayFilters, setEntry, split, storedValues, withoutOperator, writes } from './index.js';

const BRAND = Symbol.for('mongo-typed.tree');

describe('the tree brand', () => {
	it('marks every root a parse makes, each grammar told apart', () => {
		const update = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] });
		const trees = { document: parseDocument({ a: 1 }), expression: parseExpression({ $add: ['$a', 1] }), filter: parseFilter({ a: 1 }), projection: parseProjection({ a: 1 }), update };
		const checks = { document: isDocumentTree, expression: isExpressionTree, filter: isFilterTree, projection: isProjectionTree, update: isUpdateTree };

		for (const [grammar, tree] of Object.entries(trees)) {
			assert.ok(isClauseTree(tree), grammar);
			for (const [name, check] of Object.entries(checks)) assert.equal(check(tree), name === grammar, `${name} of a ${grammar}`);
		}

		assert.ok(update.form === 'operators' && isArrayFilterNode(update.arrayFilters[0]));
		assert.ok(isArrayFilterNode(parseArrayFilters([{ 'e.k': 1 }])[0]));
		assert.ok(!isFilterTree(parseArrayFilters([{ 'e.k': 1 }])[0]), 'an array filter is not a filter tree');
	});

	it('carries the major version, out of sight: not enumerable, not in JSON, not in a spread', () => {
		const filter = parseFilter({ a: 1 });
		const descriptor = Object.getOwnPropertyDescriptor(filter, BRAND)!;

		assert.equal(descriptor.value, 3);
		assert.equal(descriptor.enumerable, false);
		assert.deepEqual(Object.keys(filter), ['clauses', 'kind']);
		assert.equal(JSON.stringify(filter), JSON.stringify({ clauses: filter.clauses, kind: 'filter' }));
		assert.ok(!isClauseTree({ ...filter }), 'a spread carries none');
		assert.ok(!isClauseTree({ [BRAND]: 4, clauses: [], kind: 'filter' }), 'another major\'s tree is not this one\'s');
		assert.ok(!isClauseTree({ [BRAND]: 2, clauses: [], kind: 'filter' }), 'nor is a 2.x copy\'s');
	});

	it('is not a shape: a plain object of a tree\'s fields, or a filter with a kind field, carries none', () => {
		assert.ok(!isClauseTree({ clauses: [], kind: 'filter' }));
		assert.ok(!isFilterTree({ kind: 'filter' }));
		assert.ok(!isClauseTree({ kind: 'update', status: 'open' }), 'a raw filter naming a kind field');

		const filter = parseFilter({ kind: 'filter' });

		assert.ok(isFilterTree(filter));
		assert.ok(!isFilterTree(filter.clauses[0]), 'a clause is not a root');
	});

	it('is kept by the transforms, and given only where every input carried it', () => {
		const filter = parseFilter({ a: 1, b: 2 });
		const { matched, rest } = split(filter, clause => clause.kind === 'field' && clause.path.raw === 'a');

		assert.ok(isFilterTree(matched) && isFilterTree(rest));
		assert.ok(isFilterTree(mapValues(filter, pathMatcher(['a']), () => 5)));
		assert.ok(isFilterTree(canonical(filter)));
		assert.ok(isFilterTree(and(filter, parseFilter({ c: 1 }))));
		assert.ok(isFilterTree(or(filter, parseFilter({ c: 1 }))));

		const spread = { ...filter };

		assert.throws(() => replaceClauses(spread, pathMatcher(['a']), () => null), TypeError, 'a hand-built input is refused');
		assert.throws(() => and(spread, parseFilter({ c: 1 })), TypeError, 'and so is a fold with one');
		assert.ok(!isClauseTree(spread), 'and is never written to');
	});
});

/** What a cast or a JS caller may hand past the types: a plain clause of each grammar, and other things no parse made. */
const filterRaw = { a: 1 };
const updateRaw = { $set: { a: 1 } };
const brandless: Record<string, () => unknown> = {
	'a plain clause': () => filterRaw,
	'a plain update': () => updateRaw,
	'a spread filter': () => ({ ...parseFilter(filterRaw) }),
	'a spread update': () => ({ ...parseUpdate(updateRaw) }),
	'a tree\'s shape': () => ({ clauses: [], kind: 'filter' }),
	'a tree of 2.x': () => Object.defineProperty({ clauses: [], kind: 'filter' }, BRAND, { value: 2 }),
	'a tree of a kind this copy doesn\'t know': () => branded({ kind: 'stage', op: '$match' }),
	'a tree of another major': () => Object.defineProperty({ clauses: [], kind: 'filter' }, BRAND, { value: 4 }),
	'null': () => null,
	'undefined': () => undefined
};

/** `node` branded as this major brands a root: what a later 3.x's parse hands this copy. */
function branded<T extends object>(node: T): T {
	return Object.defineProperty(node, BRAND, { value: 3 });
}

describe('every function taking a tree refuses anything else', () => {
	const projection = () => parseProjection({ a: 1 });
	// Each function with the tree argument left to fill, a branded tree of its grammar in every other place.
	const takers: Record<string, (tree: never) => unknown> = {
		and: tree => and(parseFilter({ b: 1 }), tree),
		canonical: tree => canonical(tree),
		comparisons: tree => comparisons(tree),
		conditionLeaves: tree => conditionLeaves(tree),
		deferredParts: tree => deferredParts(tree),
		documentValues: tree => documentValues(tree),
		equalityPins: tree => equalityPins(tree, 'everyRow'),
		fieldConditions: tree => fieldConditions(tree),
		filterReads: tree => filterReads(tree),
		flatten: tree => flatten(tree),
		mapPaths: tree => mapPaths(tree, []),
		mapValues: tree => mapValues(tree, pathMatcher(['a']), () => 2),
		mergeProjections: tree => mergeProjections(projection(), tree),
		moveEntry: tree => moveEntry(tree, { op: '$set', path: 'a' }, '$setOnInsert'),
		narrowProjection: tree => narrowProjection(tree, projection()),
		opaqueNodes: tree => opaqueNodes(tree),
		or: tree => or(tree),
		pinnedId: tree => pinnedId(tree),
		projectionReads: tree => projectionReads(tree),
		reads: tree => reads(tree),
		removeEntries: tree => removeEntries(tree, pathMatcher(['a'])),
		removeFromProjection: tree => removeFromProjection(tree, ['a']),
		replaceClauses: tree => replaceClauses(tree, pathMatcher(['a']), () => null),
		serialize: tree => serialize(tree),
		setEntry: tree => setEntry(tree, { op: '$set', path: 'b', value: 1 }),
		split: tree => split(tree, () => true),
		storedValues: tree => storedValues(tree),
		withoutOperator: tree => withoutOperator(tree, '$set'),
		writes: tree => writes(tree)
	};

	it('with a TypeError naming the function, for whatever carries no brand', () => {
		for (const [name, take] of Object.entries(takers)) {
			for (const [given, value] of Object.entries(brandless)) {
				assert.throws(() => take(value() as never), (error: unknown) => error instanceof TypeError && error.message.startsWith(`${name}: expected a parsed `), `${name} of ${given}`);
			}
		}
	});

	it('and for a tree of another grammar', () => {
		const filter = parseFilter(filterRaw);
		const update = parseUpdate(updateRaw);

		assert.throws(() => fieldConditions(update as never), { message: 'fieldConditions: expected a parsed filter tree, got a parsed update tree' });
		assert.throws(() => writes(filter as never), { message: 'writes: expected a parsed update tree, got a parsed filter tree' });
		assert.throws(() => mergeProjections(projection(), filter as never), { message: 'mergeProjections: expected a parsed projection tree, got a parsed filter tree' });
		assert.throws(() => reads(filter as never), { message: 'reads: expected a parsed expression tree, got a parsed filter tree' });
		assert.throws(() => documentValues(parseExpression('$a') as never), { message: 'documentValues: expected a parsed document tree, got a parsed expression tree' });
		assert.throws(() => mapValues(projection() as never, pathMatcher(['a']), () => 2), { message: 'mapValues: expected a parsed document, filter or update tree, got a parsed projection tree' });
		assert.throws(() => mapPaths(parseDocument({ a: 1 }) as never, []), { message: 'mapPaths: expected a parsed filter, projection or update tree, got a parsed document tree' });
		assert.throws(() => withoutOperator(projection() as never, '$set'), { message: 'withoutOperator: expected a parsed filter or update tree, got a parsed projection tree' });
	});

	it('serialize: a plain object, never undefined, so no plain filter or projection reaches a driver as one matching or showing all', () => {
		assert.throws(() => serialize(filterRaw as never), { message: 'serialize: expected a parsed tree, got an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)', name: 'TypeError' });
		assert.throws(() => serialize({ ...parseProjection({ a: 1 }) }), { message: 'serialize: expected a parsed tree, got an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)' });
		assert.throws(() => serialize('$a' as never), { message: 'serialize: expected a parsed tree, got a string' });
		assert.throws(() => serialize([updateRaw] as never), { message: 'serialize: expected a parsed tree, got an array' });
		assert.throws(() => serialize(brandless['a tree of another major']!() as never), { message: 'serialize: expected a parsed tree, got a tree of mongo-typed 4' });
		assert.throws(() => serialize(brandless['a tree of 2.x']!() as never), { message: 'serialize: expected a parsed tree, got a tree of mongo-typed 2' });
	});

	it('a branded root of a kind this copy doesn\'t know: a later 3.x\'s, never read as an expression', () => {
		const stage = branded({ kind: 'stage', op: '$match' });

		assert.ok(!isClauseTree(stage) && !isExpressionTree(stage));
		assert.throws(() => serialize(stage as never), { message: 'serialize: expected a parsed tree, got an unknown tree kind \'stage\'' });
		assert.throws(() => reads(stage as never), { message: 'reads: expected a parsed expression tree, got an unknown tree kind \'stage\'' });
		assert.throws(() => canonical(stage as never), { message: 'canonical: expected a parsed tree, got an unknown tree kind \'stage\'' });
		assert.throws(() => writes(branded({ clauses: [], form: 'patch', kind: 'update' }) as never), { message: 'writes: expected a parsed update tree, got an update of unknown form \'patch\'' });
	});

	it('a node inside a branded root of a kind this copy doesn\'t know: refused, never written as nothing', () => {
		assert.throws(() => serialize(branded({ clauses: [{ kind: 'future' }], kind: 'filter' }) as never), { message: 'unknown tree kind \'future\'' });
		assert.throws(() => serialize(branded({ form: 'pipeline', kind: 'update', stages: [{ op: '$match' }] }) as never), { message: 'unknown tree op \'$match\'' });
		assert.throws(() => serialize(branded({ form: 'later', kind: 'operator', op: '$add' }) as never), { message: 'unknown tree form \'later\'' });
		assert.throws(() => serialize(branded({ entries: [{ key: 'a', kind: 'future' }], grammar: 'find', kind: 'projection' }) as never), { message: 'unknown tree kind \'future\'' });
		assert.throws(() => serialize(branded({ kind: 'item', root: { kind: 'future' } }) as never), { message: 'unknown tree kind \'future\'' });
	});

	it('equalityPins: a mode it doesn\'t know', () => {
		assert.throws(() => equalityPins(parseFilter(filterRaw), 'everyrow' as never), { message: 'equalityPins: expected a mode of \'everyRow\', \'mongoSeed\' or \'topLevel\', got \'everyrow\'' });
	});

	it('serialize: a sub-tree, which carries no brand of its own', () => {
		const filter = parseFilter({ $expr: { $gt: ['$a', 1] }, $or: [{ b: 1 }, { c: 1 }] });
		const [expr, logical] = filter.clauses;

		assert.ok(expr?.kind === 'expr' && logical?.kind === 'logical');
		assert.throws(() => serialize(expr.expression), TypeError);
		assert.throws(() => serialize(logical.arms[0]!), TypeError);
		assert.throws(() => reads(expr.expression), TypeError);
	});

	it('mapValuesAsync: rejects', async () => {
		await assert.rejects(mapValuesAsync(filterRaw as never, pathMatcher(['a']), () => 2), { message: 'mapValuesAsync: expected a parsed document, filter or update tree, got an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)' });
	});

	it('serializeArrayFilters: each entry an array filter a parse made, or one it passed over', () => {
		const update = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': 1 }] });

		assert.ok(update.form === 'operators');
		assert.deepEqual(serializeArrayFilters(update.arrayFilters), [{ 'e.k': 1 }]);
		assert.deepEqual(serializeArrayFilters(parseArrayFilters([null, { 'e.k': 1 }, undefined])), [null, { 'e.k': 1 }, undefined]);
		assert.throws(() => serializeArrayFilters([{ 'e.k': 1 }] as never), { message: 'serializeArrayFilters: expected a parsed array filter tree, got an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)' });
		assert.throws(() => serializeArrayFilters([{ kind: 1 }] as never), TypeError, 'a raw array filter on an identifier `kind` is no skipped entry');
		// What 2.0.0's parse leaves for a null or undefined it passes over: unbranded, of exactly this shape.
		assert.deepEqual(serializeArrayFilters([{ kind: 'skipped', value: null }, { kind: 'skipped', value: undefined }] as never), [null, undefined]);
		for (const entry of [{ kind: 'skipped', value: { 'e.k': 1 } }, { kind: 'skipped', other: 1, value: null }, { kind: 'skipped' }, Object.assign(Object.create({ inherited: 1 }), { kind: 'skipped', value: null })]) {
			assert.throws(() => serializeArrayFilters([entry] as never), TypeError, JSON.stringify(entry));
		}
		assert.throws(() => serializeArrayFilters([parseFilter(filterRaw)] as never), { message: 'serializeArrayFilters: expected a parsed array filter tree, got a parsed filter tree' });
		assert.throws(() => serializeArrayFilters({ 'e.k': 1 } as never), { message: 'serializeArrayFilters: expected a list of array filters, got an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)' });
	});
});

describe('every tree the library gives serialises', () => {
	it('from each parse, transform and builder, exactly', () => {
		const filter = parseFilter({ $and: [{ a: 1 }, { b: 1 }], c: 1 });
		const update = parseUpdate({ $inc: { n: 1 }, $set: { 'a': 1, 'xs.$[e].v': 2 } }, { arrayFilters: [{ 'e.k': 1 }] });
		const pipeline = parseUpdate([{ $set: { total: { $add: ['$a', 1] } } }, { $unset: 'b' }]);
		const projection = parseProjection({ a: 1, b: 1 });
		const deferred = parseFilter({ 'account.name': 'x', 'c': 1 }, { defer: { match: pathMatcher(['account'], { relation: 'within' }) } });
		const given: [string, ClauseTree | undefined, unknown][] = [
			['parseFilter', filter, { $and: [{ a: 1 }, { b: 1 }], c: 1 }],
			['parseUpdate', update, { $inc: { n: 1 }, $set: { 'a': 1, 'xs.$[e].v': 2 } }],
			['parseUpdate, a pipeline', pipeline, [{ $set: { total: { $add: ['$a', 1] } } }, { $unset: 'b' }]],
			['parseProjection', projection, { a: 1, b: 1 }],
			['parseProjection, a stage\'s', parseProjection({ a: { $add: ['$b', 1] } }, { grammar: 'aggregation' }), { a: { $add: ['$b', 1] } }],
			['parseExpression', parseExpression({ $add: ['$a', 1] }), { $add: ['$a', 1] }],
			['parseExpression, a reference', parseExpression('$a'), '$a'],
			['parseDocument', parseDocument({ _id: 'x', a: [1] }), { _id: 'x', a: [1] }],
			['parseArrayFilters', parseArrayFilters([{ 'e.k': 1 }])[0] as ClauseTree, { 'e.k': 1 }],
			['an update\'s array filter', update.form === 'operators' ? update.arrayFilters[0] as ClauseTree : undefined, { 'e.k': 1 }],
			['mapValues, a filter', mapValues(filter, pathMatcher(['a']), () => 2), { $and: [{ a: 2 }, { b: 1 }], c: 1 }],
			['mapValues, an update', mapValues(update, pathMatcher(['a']), () => 2), { $inc: { n: 1 }, $set: { 'a': 2, 'xs.$[e].v': 2 } }],
			['mapValues, a pipeline', mapValues(parseUpdate([{ $set: { total: 1 } }]), pathMatcher(['total']), () => 3), [{ $set: { total: 3 } }]],
			['mapValues, a document', mapValues(parseDocument({ a: 1 }), pathMatcher(['a']), () => 2), { a: 2 }],
			['mapValues, unchanged', mapValues(filter, pathMatcher(['z']), () => 2), { $and: [{ a: 1 }, { b: 1 }], c: 1 }],
			['replaceClauses', replaceClauses(filter, pathMatcher(['b']), () => null), { $and: [{ a: 1 }], c: 1 }],
			['split, matched', split(filter, clause => clause.kind === 'field' && clause.path.raw === 'a').matched, { a: 1 }],
			['split, rest', split(filter, clause => clause.kind === 'field' && clause.path.raw === 'a').rest, { $and: [{ b: 1 }], c: 1 }],
			['split, nothing claimed', split(filter, () => false).matched, {}],
			['split, a deferred part off', split(deferred, clause => clause.kind === 'deferred').rest, { c: 1 }],
			['flatten', flatten(filter), { a: 1, b: 1, c: 1 }],
			['withoutOperator, a filter', withoutOperator(parseFilter({ $comment: 'x', a: 1 }), '$comment'), { a: 1 }],
			['withoutOperator, an update', withoutOperator(update, '$inc'), { $set: { 'a': 1, 'xs.$[e].v': 2 } }],
			['withoutOperator, a pipeline', withoutOperator(pipeline, '$unset'), [{ $set: { total: { $add: ['$a', 1] } } }]],
			['setEntry', setEntry(update, { op: '$set', path: 'b', value: 2 }), { $inc: { n: 1 }, $set: { 'a': 1, 'b': 2, 'xs.$[e].v': 2 } }],
			['removeEntries', removeEntries(update, pathMatcher(['xs'], { relation: 'within' })), { $inc: { n: 1 }, $set: { a: 1 } }],
			['moveEntry', moveEntry(update, { op: '$set', path: 'a' }, '$setOnInsert'), { $inc: { n: 1 }, $set: { 'xs.$[e].v': 2 }, $setOnInsert: { a: 1 } }],
			['mapPaths, a filter', mapPaths(parseFilter({ a: 1 }), [{ from: 'a', to: 'b' }]), { b: 1 }],
			['mapPaths, an update', mapPaths(parseUpdate(updateRaw), [{ from: 'a', to: 'b' }]), { $set: { b: 1 } }],
			['mapPaths, a projection', mapPaths(projection, [{ from: 'a', to: 'c' }]), { b: 1, c: 1 }],
			['and', and(filter, parseFilter({ d: 1 })), { $and: [{ $and: [{ a: 1 }, { b: 1 }], c: 1 }, { d: 1 }] }],
			['and, of none', and(), {}],
			['or', or(parseFilter({ a: 1 }), parseFilter({ b: 1 })), { $or: [{ a: 1 }, { b: 1 }] }],
			['canonical, a filter', canonical(parseFilter({ a: { $eq: 1 } })), { a: 1 }],
			['canonical, an array filter', canonical(parseArrayFilters([{ 'e.k': { $eq: 1 } }])[0] as ClauseTree), { 'e.k': 1 }],
			['mergeProjections', mergeProjections(parseProjection({ a: 1 }), parseProjection({ _id: 0, b: 1 })), { a: 1, b: 1 }],
			['narrowProjection', narrowProjection(parseProjection({ 'a': 1, 'b.c': 1 }), parseProjection({ b: 1 })), { 'b.c': 1 }],
			['removeFromProjection', removeFromProjection(projection, ['b', '_id']), { _id: 0, a: 1 }],
			['projectionOf', projectionOf(['a', 'a.b', 'c']), { a: 1, c: 1 }]
		];

		for (const [producer, tree, raw] of given) {
			assert.ok(isClauseTree(tree), `${producer} brands its tree`);
			assert.deepEqual(serialize(tree), raw, producer);
		}

		// An entry setEntry adds goes after those there, as the update gave them.
		assert.deepEqual(Object.keys((serialize(setEntry(update, { op: '$set', path: 'b', value: 2 })) as { $set: object }).$set), ['a', 'xs.$[e].v', 'b']);
	});
});

/** A tree of each grammar, as `library` parses it. */
function treesOf(library: typeof import('./index.js')): Record<string, unknown> {
	return {
		'array filter': library.parseArrayFilters([{ 'e.k': 1 }])[0],
		'document': library.parseDocument({ a: 1 }),
		'expression': library.parseExpression({ $add: ['$a', 1] }),
		'filter': library.parseFilter({ a: 1 }),
		'projection': library.parseProjection({ a: 1 }),
		'update': library.parseUpdate({ $set: { a: 1 } })
	};
}

/** Each parse, with where it reads a tree handed to it: at its top, and nested where it reads clause data. */
const parses: Record<string, { nested: (tree: unknown) => unknown, top: (tree: unknown) => unknown }> = {
	'parseArrayFilters': { nested: tree => parseArrayFilters([{ 'e.k': { $in: [tree] } }]), top: tree => parseArrayFilters([tree]) },
	'parseDocument': { nested: tree => parseDocument({ a: { b: [tree] } }), top: tree => parseDocument(tree) },
	'parseExpression': { nested: tree => parseExpression({ $add: ['$a', tree] }), top: tree => parseExpression(tree) },
	'parseFilter': { nested: tree => parseFilter({ $or: [{ a: { $elemMatch: tree } }, { b: 1 }] }), top: tree => parseFilter(tree) },
	'parseProjection': { nested: tree => parseProjection({ a: tree }, { grammar: 'aggregation' }), top: tree => parseProjection(tree) },
	'parseUpdate': { nested: tree => parseUpdate({ $set: { a: { b: tree } } }), top: tree => parseUpdate(tree) },
	'parseUpdate arrayFilters': { nested: tree => parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': tree }] }), top: tree => parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [tree] }) }
};

/** Asserts `run` refuses a tree handed to `caller` as a plain clause, `nested` or at its top. */
function refusesTree(run: () => unknown, caller: string, grammar: string, nested: boolean): void {
	assert.throws(run, { message: `${caller}: expected a plain clause, got ${nested ? 'one holding ' : ''}a parsed ${grammar} tree`, name: 'TypeError' }, `${caller} of a ${grammar} tree${nested ? ', nested' : ''}`);
}

describe('a parse refuses a tree, never reading it as a clause', () => {
	it('of every grammar, at its top and nested where it reads clause data', () => {
		for (const [name, { nested, top }] of Object.entries(parses)) {
			for (const [grammar, tree] of Object.entries(treesOf({ parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate } as never))) {
				const caller = name.split(' ')[0]!;

				refusesTree(() => top(tree), caller, grammar, false);
				refusesTree(() => nested(tree), caller, grammar, true);
			}
		}
	});

	it('and so does a transform reading what it is handed as a clause or a value', () => {
		const filter = parseFilter({ a: 1 });

		refusesTree(() => mapValues(filter, pathMatcher(['a']), () => parseFilter({ b: 1 })), 'mapValues', 'filter', false);
		refusesTree(() => setEntry(parseUpdate(updateRaw), { op: '$set', path: 'b', value: parseFilter({ b: 1 }) }), 'setEntry', 'filter', true);
		refusesTree(() => replaceClauses(filter, pathMatcher(['a']), clause => ({ ...clause, condition: { kind: 'equals', value: parseProjection({ a: 1 }) } })), 'replaceClauses', 'projection', true);
	});

	it('by its brand alone: a plain clause on fields a tree has is data', () => {
		const raw = { clauses: [{ kind: 'field' }], entries: [], kind: 'filter' };

		assert.deepEqual(serialize(parseFilter(raw)), raw);
		assert.deepEqual(serialize(parseDocument({ kind: 'item', root: { kind: 'value' } })), { kind: 'item', root: { kind: 'value' } });
		assert.deepEqual(serialize(parseUpdate({ $set: { form: 'operators', kind: 'update' } })), { $set: { form: 'operators', kind: 'update' } });
	});
});

describe('what a tree computes reads, told from its root', () => {
	const none = { isByName: false, isRebound: false, isUncheckable: false, shapeOnlyPaths: [], through: [] };

	it('storedValues: each expression a pipeline stores, with what it reads', () => {
		const update = parseUpdate([
			{ $set: { sum: { $add: ['$a', '$b'] }, tag: 'x' } },
			{ $set: { near: { $let: { in: { $add: ['$$v.e', 1] }, vars: { v: '$c.d' } } } } },
			{ $project: { p: '$q' } },
			{ $replaceWith: '$$ROOT' }
		]);
		const stored = storedValues(update).map(({ kind, op, path, reads: read }) => ({ kind, op, path: path.raw, reads: read }));

		assert.deepEqual(stored, [
			{ kind: 'expression', op: '$set', path: 'sum', reads: { ...none, paths: ['a', 'b'] } },
			{ kind: 'given', op: '$set', path: 'tag', reads: undefined },
			{ kind: 'expression', op: '$set', path: 'near', reads: { ...none, paths: ['c.d.e'], through: [{ base: 'c.d', below: 'e', variable: 'v' }] } },
			{ kind: 'expression', op: '$project', path: 'p', reads: { ...none, paths: ['q'] } },
			{ kind: 'expression', op: '$replaceWith', path: '', reads: { ...none, paths: [''] } }
		]);
	});

	it('storedValues: a variable the statement binds is read as bound outside the expression', () => {
		const [stored] = storedValues(parseUpdate([{ $set: { a: '$$x' } }], { variables: ['x'] }));

		// An expression entry always carries its reads: narrowing on kind is all it takes.
		assert.ok(stored?.kind === 'expression');
		assert.equal(stored.reads.isUncheckable, true);
	});

	it('projectionReads: each field an aggregation projection computes, at its full path', () => {
		const projection = parseProjection({ k: 1, n: { a: { $size: '$z' } }, t: '$x.y' }, { grammar: 'aggregation' });

		assert.deepEqual(projectionReads(projection).map(({ path, reads: read }) => ({ path: path.raw, reads: read })), [
			{ path: 'n.a', reads: { ...none, paths: ['z'], shapeOnlyPaths: ['z'] } },
			{ path: 't', reads: { ...none, paths: ['x.y'] } }
		]);
		assert.deepEqual(projectionReads(parseProjection({ a: 1, b: { $slice: 2 } })), []);
	});

	it('projectionReads: a constant computes nothing, as storedValues gives a $project stage\'s as given', () => {
		const raw = { lit: { $literal: 5 }, name: 'fixed', t: '$x.y' };

		assert.deepEqual(projectionReads(parseProjection(raw, { grammar: 'aggregation' })).map(({ path }) => path.raw), ['t']);
		assert.deepEqual(storedValues(parseUpdate([{ $project: raw }])).map(({ kind, path }) => [path.raw, kind]), [['lit', 'given'], ['name', 'given'], ['t', 'expression']]);
	});
});

describe('the tree brand across two copies of the library', () => {
	let copy: string;
	let other: typeof import('./index.js');

	before(async () => {
		// A second build of the library: its own modules, classes and source map, as a second install has.
		const root = join(dirname(fileURLToPath(import.meta.url)), '..');

		copy = mkdtempSync(join(tmpdir(), 'mongo-typed-copy-'));
		cpSync(root, join(copy, 'src'), { filter: path => !path.endsWith('.spec.ts'), recursive: true });
		other = await import(pathToFileURL(join(copy, 'src', 'clauses', 'index.ts')).href);
	});

	after(() => rmSync(copy, { force: true, recursive: true }));

	it('reads one another\'s trees, each grammar alike', () => {
		assert.notEqual(other.parseFilter, parseFilter, 'a copy of its own');

		const theirs = other.parseFilter({ a: 1 });

		assert.ok(isClauseTree(theirs) && isFilterTree(theirs));
		assert.ok(other.isUpdateTree(parseUpdate({ $set: { a: 1 } })));
		assert.ok(!other.isFilterTree({ clauses: [], kind: 'filter' }));
		assert.ok(isFilterTree(split(theirs, () => true).matched), 'and keeps it through a transform of its own');
	});

	it('refuses one another\'s trees where a plain clause is read', () => {
		for (const [grammar, tree] of Object.entries(treesOf(other))) refusesTree(() => parseFilter({ $and: [tree] }), 'parseFilter', grammar, true);
		refusesTree(() => other.parseFilter(parseFilter({ a: 1 })), 'parseFilter', 'filter', false);
	});

	it('takes one another\'s trees wherever a tree is taken', () => {
		const theirs = other.parseFilter({ a: 1, b: 2 });
		const ours = parseFilter({ c: 3 });

		assert.deepEqual(fieldConditions(theirs).map(({ path }) => path.raw), ['a', 'b']);
		assert.deepEqual(serialize(and(theirs, ours)), { $and: [{ a: 1, b: 2 }, { c: 3 }] });
		assert.deepEqual(other.serialize(or(theirs, ours)), { $or: [{ a: 1, b: 2 }, { c: 3 }] });
		assert.deepEqual(serialize(other.mapValues(ours, pathMatcher(['c']), () => 4)), { c: 4 });
		assert.deepEqual(writes(other.parseUpdate(updateRaw)).map(({ path }) => path.raw), ['a']);
		assert.deepEqual(other.serializeArrayFilters(parseArrayFilters([{ 'e.k': 1 }])), [{ 'e.k': 1 }]);
		assert.deepEqual(serialize(mergeProjections(other.parseProjection({ a: 1 }), parseProjection({ b: 1 }))), { a: 1, b: 1 });
		assert.throws(() => other.serialize({ ...ours }), { message: 'serialize: expected a parsed tree, got an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)' }, 'and refuses alike what neither made');
	});

	it('share what each node was parsed from: a tree one parses serialises exactly through the other', () => {
		// What a rebuild from parts would lose: an operator object of no prototype, which only its source keeps.
		const operators = Object.create(null) as Record<string, unknown>;

		operators['$gt'] = 1;

		const raw = { a: operators, b: { $in: [2, 1] } };
		const ours = parseFilter(raw);
		const theirs = other.parseFilter(raw);

		// Each writes back the one source the parse kept, whichever copy asks.
		assert.equal(Object.getPrototypeOf((other.serialize(ours) as Record<string, unknown>)['a']), null);
		assert.equal(Object.getPrototypeOf((serialize(theirs) as Record<string, unknown>)['a']), null);
		assert.deepEqual(serialize(theirs), raw);
		// eslint-disable-next-line perfectionist/sort-objects -- The order given is what is kept.
		assert.deepEqual(Object.keys(other.serialize(parseFilter({ b: 1, a: 2 }))), ['b', 'a']);
	});
});
