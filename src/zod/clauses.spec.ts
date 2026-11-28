import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import { fieldConditions, mapValues, pathMatcher, serialize, writes } from '../clauses/index.js';
import { modelClauses } from './clauses.js';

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
});
