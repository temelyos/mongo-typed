import fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { InvalidClause } from './arbitraries.js';
import type { ParseRefusal } from './refusals.js';

import { ClauseError, isClauseError, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate } from '../clauses/index.js';
import { differential } from './differential.js';
import { PARSE_REFUSAL_SEEDS, parseRefusals } from './refusals.js';

function parse({ arrayFilters, grammar, raw }: InvalidClause): unknown {
	switch (grammar) {
		case 'document': return parseDocument(raw);
		case 'expression': return parseExpression(raw);
		case 'filter': return parseFilter(raw);
		case 'projection': return parseProjection(raw);
		case 'update': return parseUpdate(raw, { arrayFilters });
	}
}

const SEEDS = Object.values(PARSE_REFUSAL_SEEDS).flat();

describe('parseRefusals()', () => {
	it('names seeds a parse refuses, each with its code', () => {
		for (const seed of SEEDS) assert.throws(() => parse(seed), { code: seed.code }, String(JSON.stringify(seed.raw)).slice(0, 60));
	});

	it('explains each seed\'s refusal against code that took it, every entry reached', () => {
		const report = differential(() => 'taken', parse, fc.constantFrom(...SEEDS), { allow: parseRefusals(), numRuns: 400, seed: 1 });

		for (const name of Object.keys(PARSE_REFUSAL_SEEDS)) assert.ok(report.allowed[name]! > 0, name);
	});

	it('takes the names a spec reaches, and tells a top-level __proto__ from another unsafe key by its path', () => {
		const allow = parseRefusals<unknown>(['top-level __proto__']);
		const refused = (raw: unknown) => ({ input: raw, new: { error: new ClauseError('UnsafeKey', raw === 'top' ? '__proto__' : 'a.constructor', 'x'), kind: 'threw' as const }, old: { kind: 'returned' as const, value: 1 } });

		assert.deepEqual(Object.keys(allow), ['top-level __proto__']);
		assert.equal(allow['top-level __proto__']!(refused('top')), true);
		assert.equal(allow['top-level __proto__']!(refused('nested')), false);
		assert.equal(parseRefusals<unknown>(['unsafe keys'])['unsafe keys']!(refused('nested')), true);
	});

	it('explains no InvalidClause, a refusal of the clause\'s form: a replacement-style update, a filter not an object', () => {
		const allow = parseRefusals<unknown>();
		const explains = (run: () => unknown) => {
			try {
				run();
			} catch (error) {
				return Object.values(allow).some(isAllowed => isAllowed({ input: undefined, new: { error, kind: 'threw' }, old: { kind: 'returned', value: 1 } }));
			}
			throw new Error('parsed');
		};

		assert.equal(explains(() => parseUpdate({ name: 'replaced' })), false);
		assert.equal(explains(() => parseFilter('name')), false);
		assert.equal(explains(() => parseFilter({ $and: [{ loc: { $near: [0, 0] } }, { loc: { $near: [0, 0] } }] })), true);
	});

	it('doesn\'t explain a refusal the old code made too, with the same code', () => {
		const error = new ClauseError('MixedOperators', 'a', 'x');
		const allow = parseRefusals<unknown>(['mixed operators']);

		assert.equal(allow['mixed operators']!({ input: 1, new: { error, kind: 'threw' }, old: { error, kind: 'threw' } }), false);
	});
});

describe('isClauseError()', () => {
	it('reads the brand, so an error from another copy of mongo-typed is one', () => {
		const brand = Symbol.for('mongo-typed.ClauseError');
		const fromAnotherCopy = Object.defineProperty(Object.assign(new Error('x'), { code: 'UnknownOperator', detail: 'x', path: '' }), brand, { value: true });

		assert.equal(isClauseError(new ClauseError('UnknownOperator', '', 'x')), true);
		assert.equal(isClauseError(fromAnotherCopy), true);
		assert.equal(isClauseError(Object.assign(new Error('x'), { code: 'UnknownOperator' })), false);
		assert.equal(isClauseError(null), false);
	});
});

describe('the positional count', () => {
	it('refuses two $ in an update path with PositionalCount, a path code', () => {
		assert.throws(() => parseUpdate({ $set: { 'a.$.b.$': 1 } }), { code: 'PositionalCount', path: 'a.$.b.$' });
		assert.throws(() => parseUpdate({ $set: { 'a.$[Bad]': 1 } }), { code: 'InvalidIdentifier' });
	});

	it('refuses a variable\'s name with InvalidVariable, not the path code InvalidIdentifier', () => {
		assert.throws(() => parseExpression({ $let: { in: 1, vars: { ROOT: 1 } } }), { code: 'InvalidVariable' });
		assert.throws(() => parseExpression({ $map: { as: 'Bad', in: '$$Bad', input: '$a' } }), { code: 'InvalidVariable' });
		assert.throws(() => parseExpression({ $let: { in: 1, vars: { 'a-b': 1 } } }), { code: 'InvalidVariable' });
		assert.throws(() => parseExpression('$$'), { code: 'InvalidVariable' });
		assert.throws(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ E: 1, e: 1 }] }), { code: 'InvalidIdentifier' });
	});
});

/** Every name is reached by its seeds: a name without one would fail every spec that spreads it. */
const NAMED: readonly ParseRefusal[] = Object.keys(PARSE_REFUSAL_SEEDS) as ParseRefusal[];

describe('PARSE_REFUSAL_SEEDS', () => {
	it('holds seeds for every refusal', () => {
		for (const name of NAMED) assert.ok(PARSE_REFUSAL_SEEDS[name].length > 0, name);
	});
});
