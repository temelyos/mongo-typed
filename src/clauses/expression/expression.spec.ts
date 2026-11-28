import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isSameClause } from '../../testing/index.js';

import { canonical, parseExpression, serialize } from '../index.js';

describe('parseExpression()', () => {
	it('reads a typed node per operator', () => {
		const node = parseExpression({ $dateToString: { date: '$at', format: '%Y' } });

		assert.equal(node.kind === 'operator' && node.op, '$dateToString');
		assert.equal(node.kind === 'operator' && node.form, 'named');
		assert.deepEqual(parseExpression({ $abs: '$n' }).kind === 'operator' && (parseExpression({ $abs: '$n' }) as { form: string }).form, 'single');
	});

	it('serialises back exactly what it read', () => {
		for (const expression of [
			{ $let: { in: { $map: { as: 'line', in: '$$line.cost', input: '$lines' } }, vars: { cost: '$total' } } },
			{ $switch: { branches: [{ case: { $gt: ['$a', 1] }, then: 'big' }], default: 'small' } },
			{ $function: { args: ['$budget'], body: 'function (b) { return b; }', lang: 'js' } },
			{ $sortArray: { input: '$lines', sortBy: { 'cost.amount': -1 } } },
			{ $getField: { field: { $literal: 'a.b' }, input: '$$ROOT' } },
			[{ total: '$amount', when: new Date(0) }, null, 1, 'x']
		]) {
			const node = parseExpression(expression);

			assert.ok(isSameClause(serialize(node), expression));
			assert.deepEqual(serialize(canonical(node)), expression);
		}
	});

	it('refuses what MongoDB refuses reading an expression', () => {
		assert.throws(() => parseExpression({ $bogus: 1 }), { code: 'UnknownOperator', message: 'Unrecognized expression \'$bogus\'' });
		assert.throws(() => parseExpression({ $push: '$a' }), { code: 'UnknownOperator' });
		assert.throws(() => parseExpression({ $add: [1], $sub: [] }), { code: 'MixedOperators' });
		// eslint-disable-next-line perfectionist/sort-objects -- A document whose first key is a field.
		assert.throws(() => parseExpression({ a: 1, $add: [] }), { code: 'OperatorSegment' });
		assert.throws(() => parseExpression({ $dateToString: { bogus: 1 } }), { code: 'InvalidOperand' });
		assert.throws(() => parseExpression('$a.$b'), { code: 'OperatorSegment' });
		assert.throws(() => parseExpression('$a.__proto__'), { code: 'UnsafeKey' });
		assert.throws(() => parseExpression({ 'a.b': 1 }), { code: 'InvalidClause' });
	});

	it('reads digits in a field path as field names, as aggregation does', () => {
		const node = parseExpression('$lines.0.cost');

		assert.deepEqual(node.kind === 'fieldRef' && node.path.field, 'lines.0.cost');
	});
});
