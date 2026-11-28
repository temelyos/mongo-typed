import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { and, canonical, isArrayFilterNode, isClauseTree, isDocumentTree, isExpressionTree, isFilterTree, isProjectionTree, isUpdateTree, mapValues, or, parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, pathMatcher, replaceClauses, serialize, split } from './index.js';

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

		assert.equal(descriptor.value, 2);
		assert.equal(descriptor.enumerable, false);
		assert.deepEqual(Object.keys(filter), ['clauses', 'kind']);
		assert.equal(JSON.stringify(filter), JSON.stringify({ clauses: filter.clauses, kind: 'filter' }));
		assert.ok(!isClauseTree({ ...filter }), 'a spread carries none');
		assert.ok(!isClauseTree({ [BRAND]: 3, clauses: [], kind: 'filter' }), 'another major\'s tree is not this one\'s');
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

		assert.ok(!isClauseTree(replaceClauses(spread, pathMatcher(['a']), () => null)), 'a hand-built input stays unbranded');
		assert.ok(!isClauseTree(and(spread, parseFilter({ c: 1 }))), 'nor does a fold with one');
		assert.ok(!isClauseTree(spread), 'and is never written to');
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

	it('share what each node was parsed from: a tree one parses serialises exactly through the other', () => {
		// Key order and spelling a rebuild from parts would lose: an $in written as given, $eq kept.
		const raw = { b: { $in: [2, 1] }, a: { $eq: 1 } };

		assert.equal(other.serialize(parseFilter(raw)), raw);
		assert.equal(serialize(other.parseFilter(raw)), raw);
		assert.deepEqual(Object.keys(other.serialize(parseFilter({ b: 1, a: 2 }))), ['b', 'a']);
	});
});

describe('a parsed tree is frozen', () => {
	it('so an edit in place throws, rather than serialising the stale source', () => {
		const raw = { lines: { $elemMatch: { qty: 1 } }, status: { $in: ['open'] } };
		const filter = parseFilter(raw);

		assert.throws(() => (filter.clauses as unknown[]).push({}), TypeError);
		assert.throws(() => Object.assign(filter.clauses[0]!, { kind: 'expr' }), TypeError);
		assert.throws(() => Object.assign((filter.clauses[0] as { path: object }).path, { raw: 'x' }), TypeError);
		assert.ok(Object.isFrozen(parseUpdate({ $set: { a: 1 } }, { arrayFilters: [] })));
		assert.ok(Object.isFrozen(parseProjection({ a: 1 }).entries[0]));
		assert.ok(Object.isFrozen(parseDocument({ a: { b: 1 } }).root.entries[0]!.value));

		// A value held twice is read once, its second node built on first read: frozen then, its value left alone.
		const line = { qty: 1 };
		const twice = parseDocument({ a: line, b: line }).root.entries[1]!.value;

		assert.ok(twice.kind === 'object' && Object.isFrozen(twice.entries) && Object.isFrozen(twice.entries[0]));
		assert.ok(!Object.isFrozen(line));
	});

	it('but never the values it holds: they are the caller\'s own', () => {
		const raw = { a: { b: 1 }, status: { $in: ['open'] } };
		const update = { $push: { list: { $each: [{ x: 1 }] } }, $set: { doc: { y: [1] } } };

		parseFilter(raw);
		parseUpdate(update);
		parseDocument({ empty: {}, list: [] });
		assert.ok(!Object.isFrozen(raw) && !Object.isFrozen(raw.a) && !Object.isFrozen(raw.status) && !Object.isFrozen(raw.status.$in));
		assert.ok(!Object.isFrozen(update.$set.doc) && !Object.isFrozen(update.$set.doc.y) && !Object.isFrozen(update.$push.list.$each[0]));
	});
});
