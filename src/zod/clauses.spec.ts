import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import { comparisons, documentValues, fieldConditions, mapValues, parseFilter, pathMatcher, serialize, writes } from '../clauses/index.js';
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
		assert.deepEqual(mapped.form === 'operators' && mapped.arrayFilters.map(node => serialize(node)), [{ 'e.productId': 'P' }]);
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
		// A lazy that builds a new object each time it is read stops at the depth asked for, not before.
		const paths = pathSpace(z.object({ tree }), 3).map(({ path }) => path);

		assert.ok(paths.includes('tree.name') && paths.includes('tree.children.name'));
		assert.ok(paths.every(path => path.split('.').length <= 3));
	});
});
