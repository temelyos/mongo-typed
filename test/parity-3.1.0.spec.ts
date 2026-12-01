/**
 * 3.2.0 is additive: without `{ and }`, `replaceClauses` and `withoutOperator` give what 3.1.0 gave (its transforms
 * vendored in reference/filters-3.1.0.ts), result shapes and refusals alike, on filters holding `{}` arms and on objects
 * the transform leaves empty, where the emptied-arm rule drops an `$or` or refuses a `$nor`.
 */
import fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FieldClause, FilterClause } from '../src/clauses/index.js';

import { parseFilter, pathMatcher, replaceClauses, serialize, withoutOperator } from '../src/clauses/index.js';
import { arbFilter, differential } from '../src/testing/index.js';
import { arbAndCase, built } from './and-in-place-cases.js';
import { replaceClauses as replaceClauses310, withoutFilterOperator as withoutOperator310 } from './reference/filters-3.1.0.js';

const NUM_RUNS = 600;
const OPERATORS = ['$comment', '$expr', '$jsonSchema', '$where'];

type Raw = Record<string, unknown>;

function hashOf(text: string, seed: number): number {
	let hash = seed;

	for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;

	return hash;
}

/** A replacement drawn from `seed` for `clause`: kept, dropped, one clause or two. */
function replacing(seed: number): (clause: FieldClause) => FilterClause | null | readonly FilterClause[] | undefined {
	return (clause) => {
		const key = clause.path.raw;

		switch (Math.abs(hashOf(key, seed)) % 4) {
			case 0: return undefined;
			case 1: return null;
			case 2: return parseFilter({ [`${key}R`]: 1 }).clauses[0]!;
			default: return [parseFilter({ [`${key}R`]: 1 }).clauses[0]!, parseFilter({ [`${key}S`]: [2] }).clauses[0]!];
		}
	};
}

/** `raw` with a `{}` arm added to some of its `$and`, `$or` and `$nor`s, by `seed`. */
function withEmptyArms(raw: Raw, seed: number): Raw {
	return Object.fromEntries(Object.entries(raw).map(([key, value]) => {
		if (!['$and', '$nor', '$or'].includes(key) || !Array.isArray(value)) return [key, value];

		const arms = (value as Raw[]).map(arm => withEmptyArms(arm, seed + 1));

		return [key, hashOf(JSON.stringify(arms), seed) % 2 === 0 ? [...arms, {}] : arms];
	}));
}

const filters = fc.tuple(arbFilter(), fc.integer()).map(([raw, seed]) => ({ raw: withEmptyArms(raw, seed), seed }))
	.filter(({ raw }) => {
		try {
			parseFilter(raw);
			return true;
		} catch {
			return false;
		}
	});

describe('3.2.0 without { and } is 3.1.0', () => {
	it('replaceClauses dropping, keeping and replacing drawn clauses, {} arms beside them', () => {
		const report = differential(
			({ raw, seed }: { raw: Raw, seed: number }) => serialize(replaceClauses310(parseFilter(raw), () => true, replacing(seed))),
			({ raw, seed }: { raw: Raw, seed: number }) => serialize(replaceClauses(parseFilter(raw), () => true, replacing(seed))),
			filters,
			{ numRuns: NUM_RUNS }
		);

		assert.equal(report.runs, NUM_RUNS);
	});

	it('replaceClauses on objects in every place a filter object sits, left empty or not, {} beside them', () => {
		// The cases of the { and } specs, each { and } turned to null: what 3.1.0 could be asked.
		const cases = arbAndCase({}, true).map(drawn => ({ ...drawn, returns: drawn.returns.map(each => (each.kind === 'and' ? { kind: 'null' as const } : each)) }));
		const run = (transform: typeof replaceClauses310) => (drawn: Parameters<typeof built>[0]) => {
			const each = built(drawn);

			return serialize(transform(parseFilter(each.given), pathMatcher(each.paths), (_, site) => each.replace(site.path!.raw) as FilterClause | null | readonly FilterClause[]));
		};
		const report = differential(run(replaceClauses310), run(replaceClauses), cases, { numRuns: NUM_RUNS });

		assert.equal(report.runs, NUM_RUNS);
	});

	it('withoutOperator, {} arms beside what it removes', () => {
		const report = differential(
			({ ops, raw }: { ops: string[], raw: Raw }) => serialize(withoutOperator310(parseFilter(raw), new Set(ops))),
			({ ops, raw }: { ops: string[], raw: Raw }) => serialize(withoutOperator(parseFilter(raw), ops)),
			fc.record({ ops: fc.subarray(OPERATORS, { minLength: 1 }), raw: filters.map(({ raw }) => raw) }),
			{ numRuns: NUM_RUNS }
		);

		assert.equal(report.runs, NUM_RUNS);
	});
});
