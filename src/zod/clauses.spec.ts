import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import type { FieldPath } from '../clauses/index.js';

import { comparisons, deferredParts, documentValues, fieldConditions, mapPaths, mapValues, parseFilter, pathMatcher, serialize, serializeArrayFilters, setEntry, split, writes } from '../clauses/index.js';
import { arbDocument, arbExpression, arbFilter, arbPath, arbProjection, arbUpdate, isSameClause } from '../testing/index.js';
import { modelClauses, pathSpace } from './clauses.js';

const order = z.object({
	codes: z.object({ 0: z.string() }),
	labels: z.record(z.string(), z.string()),
	lines: z.array(z.object({ productId: z.string(), qty: z.number() })),
	range: z.tuple([z.string(), z.date()]),
	tagged: z.union([z.object({ at: z.array(z.string()) }), z.object({ at: z.record(z.string(), z.string()) })])
});

const clauses = modelClauses(order);

function kinds(raw: object): string[][] {
	return fieldConditions(clauses.parseFilter(raw)).map(({ path }) => path.segments.map(segment => segment.kind));
}

describe('modelClauses() and a tree', () => {
	it('refuses one where it reads a plain clause, as every parse does', () => {
		const clauses = modelClauses(z.object({ a: z.number(), xs: z.array(z.object({ k: z.number() })) }));
		const filter = parseFilter({ a: 1 });

		assert.throws(() => clauses.parseFilter(filter), { message: 'parseFilter: expected a plain clause, got a parsed filter tree', name: 'TypeError' });
		assert.throws(() => clauses.parseUpdate({ $set: { a: filter } }), { message: 'parseUpdate: expected a plain clause, got one holding a parsed filter tree' });
		assert.throws(() => clauses.parseProjection(filter), TypeError);
		assert.throws(() => clauses.parseExpression(filter), TypeError);
		assert.throws(() => clauses.parseDocument({ a: filter }), TypeError);
		assert.throws(() => clauses.parseArrayFilters([filter]), TypeError);
	});
});

describe('modelClauses()', () => {
	it('tells digits apart by the schema: an index, a record key, an object key', () => {
		assert.deepEqual(kinds({ 'codes.0': 'x', 'labels.07': 'x', 'lines.0.qty': 1, 'range.1': new Date(0) }), [
			['field', 'field'],
			['field', 'key'],
			['field', 'index', 'field'],
			['field', 'index']
		]);
	});

	it('keeps both readings where union options disagree', () => {
		assert.deepEqual(kinds({ 'tagged.at.0': 'x' }), [['field', 'field', 'digits']]);
	});

	it('refuses a zero-led index, but not a record key spelled so', () => {
		assert.throws(() => clauses.parseFilter({ 'lines.01.qty': 1 }), { code: 'MalformedIndex' });
		assert.doesNotThrow(() => clauses.parseFilter({ 'labels.01': 'x' }));
	});

	it('says whether the model declares a path', () => {
		const [declared, undeclared] = fieldConditions(clauses.parseFilter({ 'lines.qty': 1, 'notes': 'x' }));

		assert.equal(declared?.path.isDeclared, true);
		assert.equal(undeclared?.path.isDeclared, false);
	});

	it('names the field a path names, record keys kept', () => {
		assert.equal(clauses.fieldOf('lines.0.productId'), 'lines.productId');
		assert.equal(clauses.fieldOf('lines.$[e].productId'), 'lines.productId');
		assert.equal(clauses.fieldOf('labels.07'), 'labels.07');
	});

	it('reads array filters below the list their identifier names', () => {
		const update = clauses.parseUpdate({ $set: { 'lines.$[e].qty': 1 } }, { arrayFilters: [{ 'e.productId': 'p' }] });
		const mapped = mapValues(update, pathMatcher(['lines.productId']), () => 'P');

		assert.deepEqual(writes(update).map(({ path }) => path.field), ['lines.qty']);
		assert.deepEqual(mapped.form === 'operators' && serializeArrayFilters(mapped.arrayFilters), [{ 'e.productId': 'P' }]);
	});

	it('reads a matcher\'s paths by the model, so a record key in digits matches only itself', () => {
		const prices = modelClauses(z.object({ prices: z.record(z.string(), z.number()) }));
		const matcher = prices.pathMatcher(['prices.2024']);

		assert.equal(comparisons(prices.parseFilter({ 'prices.2024': 1 }), matcher).length, 1);
		assert.equal(comparisons(prices.parseFilter({ 'prices.1999': 1 }), matcher).length, 0);
		assert.equal(comparisons(parseFilter({ 'prices.1999': 1 }), pathMatcher(['prices.2024'])).length, 1, 'without a schema, either may be a position');
	});

	it('reads an inserted document by the model: record keys as keys, undeclared fields so marked', () => {
		const document = clauses.parseDocument({ labels: { '07': 'x' }, lines: [{ qty: 1 }] });

		assert.deepEqual(documentValues(document).map(({ path }) => [path.raw, path.segments.map(segment => segment.kind).join('.')]), [
			['labels', 'field'],
			['labels.07', 'field.key'],
			['lines', 'field'],
			['lines.0', 'field.index'],
			['lines.0.qty', 'field.index.field']
		]);
	});

	it('lists the paths a model declares, with what each holds, through a schema of itself', () => {
		interface Tree {
			children: Tree[],
			name: string
		}
		const tree: z.ZodType<Tree> = z.lazy(() => z.object({ children: z.array(tree), name: z.string() }));

		assert.deepEqual(pathSpace(order).map(({ kind, path }) => `${kind} ${path}`), [
			'object codes', 'field codes.0', 'record labels', 'array lines', 'object lines', 'field lines.productId', 'field lines.qty', 'field range', 'object tagged', 'array tagged.at', 'field tagged.at', 'record tagged.at'
		]);
		// A schema of itself is followed to the depth asked for.
		const paths = pathSpace(z.object({ tree }), 3).map(({ path }) => path);

		assert.ok(paths.includes('tree.name') && paths.includes('tree.children.name'));
		assert.ok(paths.every(path => path.split('.').length <= 3));
	});
});

describe('arbUpdate() on a path space', () => {
	it('draws its paths from the model, positional ones on its lists, and the parse takes them', async () => {
		const updates = await fc.sample(arbUpdate({ paths: pathSpace(order) }), { numRuns: 500, seed: 3 });
		const written = updates.flatMap(({ update }) => (Array.isArray(update) ? [] : Object.values(update).flatMap(fields => Object.keys(fields as object))));
		const accepted = updates.filter(({ arrayFilters, update }) => {
			try {
				clauses.parseUpdate(update, { arrayFilters });
				return true;
			} catch {
				return false;
			}
		});

		assert.ok(written.some(path => path === 'lines.$[e].productId' || path === 'lines.$[e].qty'), 'a filtered positional path on lines');
		assert.ok(written.some(path => path === 'lines.$.productId' || path === 'lines.$.qty'), 'a positional path on lines');
		assert.ok(written.some(path => /^labels\./.test(path)), 'a record key');

		const staged = updates.flatMap(({ update }) => (Array.isArray(update) ? update.flatMap(stage => Object.values(stage as object).flatMap(spec => (Array.isArray(spec) ? spec : typeof spec === 'object' ? Object.keys(spec as object) : []))) : []));

		assert.ok(staged.some(path => path === 'lines.productId' || path === 'lines.qty' || path === 'tagged.at'), 'a pipeline stage on a model path');
		assert.ok(accepted.length >= 450, `${accepted.length} of 500 accepted`);
	});
});

describe('modelClauses().parseDocument()', () => {
	it('tells which of a document\'s paths the model declares', () => {
		const tree = clauses.parseDocument({ labels: { a: 'x' }, lines: [{ extra: 1, qty: 2 }], note: 'n' });
		const declared = documentValues(tree).filter(({ value }) => typeof value !== 'object').map(({ path }) => `${path.raw} ${String(path.isDeclared)}`);

		assert.deepEqual(declared, ['labels.a true', 'lines.0.extra false', 'lines.0.qty true', 'note false']);
	});
});

describe('modelClauses() on large finite schemas', () => {
	it('reads every path a 600-option union or a 40-deep intersection declares', () => {
		const union = z.object({ u: z.union(Array.from({ length: 600 }, (_, index) => z.object({ [`k${index}`]: z.record(z.string(), z.string()) }))) });
		let deep: z.ZodType = z.object({ leaf: z.record(z.string(), z.string()) });

		for (let level = 0; level < 40; level++) deep = z.intersection(z.object({ [`f${level}`]: z.string() }), deep);

		const declaredKinds = (model: z.ZodType<object>, path: string) => fieldConditions(modelClauses(model).parseFilter({ [path]: 1 })).map(({ path: read }) => read.segments.map(({ kind }) => kind));

		assert.deepEqual(declaredKinds(union, 'u.k599.2024'), [['field', 'field', 'key']]);
		assert.deepEqual(declaredKinds(z.object({ d: deep }), 'd.leaf.2024'), [['field', 'field', 'key']]);
	});
});

describe('modelClauses() options', () => {
	it('passes every parse option but resolve through: upsert, outerDepth, variables', () => {
		let deep: object = { a: 1 };

		for (let level = 1; level < 180; level++) deep = { a: deep };

		assert.doesNotThrow(() => clauses.parseUpdate({ $set: { range: deep } }));
		assert.throws(() => clauses.parseUpdate({ $set: { range: deep } }, { upsert: true }), { code: 'NestingDepth' });
		assert.throws(() => clauses.parseExpression({ $abs: '$range' }, { outerDepth: 199 }), { code: 'NestingDepth' });
		assert.throws(() => clauses.parseFilter({ range: deep }, { outerDepth: 30 }), { code: 'NestingDepth' });
		assert.doesNotThrow(() => clauses.parseFilter({ $expr: { $eq: ['$range', '$$id'] } }, { variables: ['id'] }));
	});
});

describe('modelClauses() on extreme finite schemas', () => {
	it('reads paths through 5000-deep chains without the call stack, and a 5000-option union by digits in milliseconds', () => {
		let intersection: z.ZodType = z.object({ leaf: z.record(z.string(), z.string()) });
		let list: z.ZodType = z.object({ x: z.record(z.string(), z.string()) });
		let wrapped: z.ZodType = z.record(z.string(), z.string());

		for (let level = 0; level < 5000; level++) {
			intersection = z.intersection(z.object({ [`f${level}`]: z.string() }), intersection);
			list = z.array(list);
			wrapped = wrapped.optional().nullable();
		}

		const kinds = (model: z.ZodType<object>, path: string) => fieldConditions(modelClauses(model).parseFilter({ [path]: 1 })).map(({ path: read }) => read.segments.map(({ kind }) => kind));

		assert.deepEqual(kinds(z.object({ d: intersection }), 'd.leaf.2024'), [['field', 'field', 'key']]);
		assert.deepEqual(kinds(z.object({ d: list }), 'd.x.2024'), [['field', 'field', 'key']]);
		assert.deepEqual(kinds(z.object({ d: wrapped }), 'd.2024'), [['field', 'key']]);

		const union = z.object({ u: z.union(Array.from({ length: 5000 }, (_, index) => z.object({ [`k${index}`]: z.array(z.string()) }))) });
		const byModel = modelClauses(union);
		const started = performance.now();

		for (let round = 0; round < 3; round++) {
			for (let index = 0; index < 50; index++) byModel.parseFilter({ [`u.k${index}.${index}`]: 'x' });
		}
		assert.ok(performance.now() - started < 2000, `took ${performance.now() - started}ms`);
	});
});

describe('modelClauses().pathMatcher() and sparse lists', () => {
	it('refuses a sparse list of paths in milliseconds', () => {
		const paths: string[] = [];

		paths.length = 2 ** 32 - 1;

		const started = performance.now();

		assert.throws(() => clauses.pathMatcher(paths), { message: 'pathMatcher: expected paths to be a list without holes, found one at 0', name: 'TypeError' });
		assert.ok(performance.now() - started < 200, `took ${performance.now() - started}ms`);
	});

	it('refuses paths that are no list with a TypeError, as pathMatcher does', () => {
		for (const [paths, kind] of [['lines', 'a string'], [{ 0: 'lines', length: 1 }, 'an object'], [null, 'null']] as const) {
			assert.throws(() => clauses.pathMatcher(paths as never), { message: `pathMatcher: expected paths to be a list, got ${kind}`, name: 'TypeError' });
		}
	});
});

describe('modelClauses() list options that are no list', () => {
	it('are refused as the parses refuse them: arrayFilters as the clause, variables as a TypeError', () => {
		assert.throws(() => clauses.parseUpdate({ $set: { 'lines.$[e].qty': 1 } }, { arrayFilters: { e: 1 } as never }), { code: 'InvalidClause', message: 'arrayFilters must be a list, got object', path: 'arrayFilters' });
		assert.throws(() => clauses.parseArrayFilters({ e: 1 }), { code: 'InvalidClause', message: 'arrayFilters must be a list, got object', path: 'arrayFilters' });
		assert.throws(() => clauses.parseFilter({ $expr: { $eq: ['$range', '$$id'] } }, { variables: 'id' as never }), { message: 'parseFilter: expected variables to be a list, got a string', name: 'TypeError' });
	});
});

describe('the arbitraries\' paths', () => {
	it('are a TypeError where no list, null read as none', async () => {
		for (const arbitrary of [arbDocument, arbExpression, arbFilter, arbPath, arbProjection, arbUpdate]) {
			for (const [paths, kind] of [[{}, 'an object'], ['lines', 'a string'], [{ 0: { kind: 'field', path: 'lines' }, length: 1 }, 'an object']] as const) {
				assert.throws(() => arbitrary({ paths: paths as never }), { message: `${arbitrary.name}: expected paths to be a list, got ${kind}`, name: 'TypeError' }, arbitrary.name);
			}
			assert.equal((await fc.sample(arbitrary({ paths: null as never }), { numRuns: 3, seed: 1 })).length, 3);
		}
	});
});

describe('modelClauses().parseArrayFilters()', () => {
	it('reads array filters on their own', () => {
		assert.deepEqual(clauses.parseArrayFilters([{ 'l.qty': { $gt: 1 } }]).map(entry => ('identifier' in entry ? entry.identifier : entry.kind)), ['l']);
		assert.throws(() => clauses.parseArrayFilters([{ L: 1 }]), { code: 'InvalidIdentifier' });
	});
});

describe('modelClauses(): a filter deferring a part to another model', () => {
	const account = z.object({ name: z.string(), quotas: z.record(z.string(), z.number()), seats: z.array(z.object({ level: z.number() })) });
	const ticket = z.object({ account: z.string(), status: z.string() });
	const raw = { 'account.name': { $regex: '^a' }, 'account.quotas.0': 1, 'account.seats.0.level': { $gte: 2 }, 'status': 'open' };

	it('reads the deferred part, split off, as the other model reads it whole', () => {
		const filter = modelClauses(ticket).parseFilter(raw, { defer: { match: modelClauses(ticket).pathMatcher(['account'], { relation: 'within' }) } });
		const { matched, rest } = split(filter, clause => clause.kind === 'deferred');
		const [part] = deferredParts(matched);

		assert.deepEqual(serialize(rest), { status: 'open' });
		assert.equal(part!.prefix.raw, 'account');
		assert.deepEqual(modelClauses(account).parseFilter(part!.raw), modelClauses(account).parseFilter({ 'name': { $regex: '^a' }, 'quotas.0': 1, 'seats.0.level': { $gte: 2 } }));
		assert.deepEqual(fieldConditions(modelClauses(account).parseFilter(part!.raw)).map(({ path }) => path.segments.map(({ kind }) => kind)), [['field'], ['field', 'key'], ['field', 'index', 'field']]);
	});

	it('reads a key it stores below the prefix, spared, by its own model', () => {
		// A reference: the row stores the target's id, its namespace and a record of its own beneath it.
		const holder = z.object({ ref: z.object({ id: z.string(), namespace: z.string(), seen: z.record(z.string(), z.number()), tags: z.array(z.string()) }), status: z.string() });
		const owner = modelClauses(holder);
		const match = owner.pathMatcher(['ref'], { relation: 'within' });
		const stored = new Set(['id', 'namespace', 'seen', 'tags']);
		const spare = (path: FieldPath, prefix: FieldPath) => stored.has(path.segments[prefix.segments.length]!.text);
		const given = { 'ref.id': 'r1', 'ref.name': { $regex: '^a' }, 'ref.seen.2024': 1, 'status': 'open' };
		const filter = owner.parseFilter(given, { defer: { match, spare } });
		const { matched, rest } = split(filter, clause => clause.kind === 'deferred');

		assert.deepEqual(filter.clauses.map(({ kind }) => kind), ['field', 'deferred', 'field', 'field']);
		assert.deepEqual(filter.clauses[2], owner.parseFilter({ 'ref.seen.2024': 1 }).clauses[0]);
		assert.deepEqual(fieldConditions(rest).map(({ path }) => [path.raw, path.isDeclared, path.segments.map(({ kind }) => kind)]), [['ref.id', true, ['field', 'field']], ['ref.seen.2024', true, ['field', 'field', 'key']], ['status', true, ['field']]]);
		assert.ok(isSameClause(serialize(rest), { 'ref.id': 'r1', 'ref.seen.2024': 1, 'status': 'open' }));
		assert.deepEqual(deferredParts(matched).map(({ raw: part }) => part), [{ name: { $regex: '^a' } }]);

		// The model's refusals hold for a spared key: a zero-led index of its list; deferred, the key is unread.
		assert.throws(() => owner.parseFilter({ 'ref.tags.01': 'x' }, { defer: { match, spare } }), { code: 'MalformedIndex' });
		assert.deepEqual(owner.parseFilter({ 'ref.tags.01': 'x' }, { defer: { match } }).clauses.map(({ kind }) => kind), ['deferred']);
	});
});

describe('modelClauses(): transforms read what they add by the model', () => {
	const kindsOf = (path: { segments: readonly { kind: string }[] }) => path.segments.map(({ kind }) => kind);

	it('reads a path setEntry adds by the schema', () => {
		const update = setEntry(clauses.parseUpdate({ $set: { 'labels.07': 'x' } }), { op: '$set', path: 'labels.08', value: 'y' });
		const added = update.form === 'operators' ? update.clauses[0]!.entries[1]! : undefined;

		assert.deepEqual(kindsOf(added!.path), ['field', 'key']);
	});

	it('reads a path mapPaths renames by the schema', () => {
		const filter = mapPaths(clauses.parseFilter({ 'lines.0.qty': 1 }), [{ from: 'lines.qty', to: 'lines.amount' }]);

		assert.deepEqual(serialize(filter), { 'lines.0.amount': 1 }, 'the index passed through');
		assert.deepEqual(fieldConditions(filter).map(({ path }) => kindsOf(path)), [['field', 'index', 'field']]);
		assert.throws(() => mapPaths(clauses.parseFilter({ 'lines.0.qty': 1 }), [{ from: 'lines.0', to: 'lines.1' }]), { code: 'TransformRefused' });
		assert.throws(() => mapPaths(clauses.parseFilter({ 'lines.0.qty': 1 }), [{ from: 'lines.qty', to: 'items.qty' }]), { code: 'TransformRefused' });

		const labels = mapPaths(clauses.parseUpdate({ $set: { 'labels.07': 'x' } }), [{ from: 'labels.07', to: 'labels.09' }]);

		assert.deepEqual(labels.form === 'operators' && kindsOf(labels.clauses[0]!.entries[0]!.path), ['field', 'key']);
	});
});
