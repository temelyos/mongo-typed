/**
 * The library's guarantees, fuzzed: every clause a parse accepts serialises back exactly; every transform's output
 * parses; a transform that changes nothing returns the same tree; every invalid form is refused with its code.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ClauseTree, ValueSite } from './index.js';

import { arbDocument, arbExpression, arbFilter, arbInvalid, arbProjection, arbUpdate, cloneClause, isSameClause } from '../testing/index.js';
import { and, canonical, isClauseError, mapValues, or, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, serialize, serializeArrayFilters } from './index.js';

const NUM_RUNS = 400;

/** A mapper that changes every value it is offered, keeping what it would read as. */
const changeEach = ({ value }: ValueSite) => {
	if (typeof value === 'string') return `${value}!`;
	if (typeof value === 'number') return value + 1;
	if (typeof value === 'boolean') return !value;

	return cloneClause(value);
};

/** `parse(raw)`, or `undefined` where the parse refuses it (with a ClauseError, never anything else). */
function accepted<T>(parse: () => T): T | undefined {
	try {
		return parse();
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return undefined;
	}
}

function assertExact(tree: ClauseTree, raw: unknown): void {
	assert.ok(isSameClause(serialize(tree), raw), 'serialises back as given');
}

describe('acceptance: round trip', () => {
	it('serialises every grammar back exactly, as given and rebuilt from its parts', async () => {
		await fc.assert(fc.property(arbFilter(), (raw) => {
			const tree = accepted(() => parseFilter(raw));

			if (!tree) return;
			assertExact(tree, raw);
			// Every value rebuilt: each node above one is rebuilt from its parts, key order and all.
			assert.ok(isSameClause(serialize(mapValues(tree, () => true, ({ value }) => cloneClause(value))), raw, { prototypes: false }), 'rebuilt as given, null prototypes aside');
		}), { numRuns: NUM_RUNS });

		await fc.assert(fc.property(arbUpdate(), ({ arrayFilters, update }) => {
			const tree = accepted(() => parseUpdate(update, { arrayFilters }));

			if (!tree) return;
			assertExact(tree, update);
			assert.ok(isSameClause(serialize(canonical(tree)), update, { prototypes: false }), 'rebuilt as given, null prototypes aside');
		}), { numRuns: NUM_RUNS });

		for (const [arbitrary, parse] of [
			[arbExpression(), parseExpression],
			[arbProjection(), parseProjection],
			[arbDocument(), parseDocument]
		] as const) {
			await fc.assert(fc.property(arbitrary as fc.Arbitrary<unknown>, (raw) => {
				const tree = accepted(() => parse(raw));

				if (!tree) return;
				assertExact(tree, raw);
				assert.ok(isSameClause(serialize(canonical(tree)), raw, { prototypes: false }), 'rebuilt as given, null prototypes aside');
			}), { numRuns: NUM_RUNS });
		}
	});

	it('accepts at least 90% of what each arbitrary draws, so the properties above test parsed trees', async () => {
		const rate = (raws: readonly unknown[], parse: (raw: any) => unknown) => raws.filter(raw => accepted(() => parse(raw)) !== undefined).length / raws.length;
		const sample = <T>(arbitrary: fc.Arbitrary<T>) => fc.sample(arbitrary, { numRuns: 500, seed: 1 });

		for (const [name, found] of [
			['filters', rate(await sample(arbFilter()), parseFilter)],
			['updates', rate(await sample(arbUpdate()), ({ arrayFilters, update }) => parseUpdate(update, { arrayFilters }))],
			['expressions', rate(await sample(arbExpression()), parseExpression)],
			['projections', rate(await sample(arbProjection()), parseProjection)],
			['documents', rate(await sample(arbDocument()), parseDocument)]
		] as const) {
			assert.ok(found >= 0.9, `${name}: ${Math.round(found * 100)}% accepted`);
		}
	});
});

describe('acceptance: closure', () => {
	it('parses what every transform returns', async () => {
		await fc.assert(fc.property(arbFilter(), arbFilter(), (left, right) => {
			const a = accepted(() => parseFilter(left));
			const b = accepted(() => parseFilter(right));

			if (!a || !b) return;

			// and() and or() refuse a fold mongod's planner refuses; what they return parses.
			for (const tree of [mapValues(a, () => true, changeEach), mapValues(a, () => true, changeEach, { expr: true }), accepted(() => and(a, b)), accepted(() => or(a, b)), canonical(a)]) {
				if (tree) parseFilter(serialize(tree));
			}
		}), { numRuns: NUM_RUNS });

		await fc.assert(fc.property(arbUpdate(), ({ arrayFilters, update }) => {
			const tree = accepted(() => parseUpdate(update, { arrayFilters }));

			if (!tree) return;

			for (const result of [mapValues(tree, () => true, changeEach), canonical(tree)]) {
				parseUpdate(serialize(result), { arrayFilters: result.form === 'operators' ? serializeArrayFilters(result.arrayFilters) : undefined });
			}
		}), { numRuns: NUM_RUNS });

		await fc.assert(fc.property(arbDocument(), (raw) => {
			parseDocument(serialize(mapValues(parseDocument(raw), () => true, changeEach)));
		}), { numRuns: NUM_RUNS });
	});
});

describe('acceptance: identity', () => {
	it('returns the same tree from a transform that changes nothing', async () => {
		await fc.assert(fc.property(arbFilter(), arbUpdate(), arbDocument(), (filter, { arrayFilters, update }, document) => {
			for (const tree of [accepted(() => parseFilter(filter)), accepted(() => parseUpdate(update, { arrayFilters })), parseDocument(document)]) {
				if (!tree) continue;

				assert.equal(mapValues(tree, () => false, changeEach), tree);
				assert.equal(mapValues(tree, () => true, ({ value }) => value), tree);
			}

			const tree = accepted(() => parseFilter(filter));

			if (tree) {
				assert.equal(and(tree), tree);
				assert.equal(or(tree), tree);
			}
		}), { numRuns: NUM_RUNS });
	});
});

describe('acceptance: refusal', () => {
	it('refuses every invalid form with its code', async () => {
		const parsers = {
			document: (raw: unknown) => parseDocument(raw),
			expression: (raw: unknown) => parseExpression(raw),
			filter: (raw: unknown) => parseFilter(raw),
			projection: (raw: unknown) => parseProjection(raw),
			update: (raw: unknown, arrayFilters?: readonly unknown[]) => parseUpdate(raw, { arrayFilters })
		};

		await fc.assert(fc.property(arbInvalid(), ({ arrayFilters, code, grammar, raw }) => {
			assert.throws(() => parsers[grammar](raw, arrayFilters), { code });
		}), { numRuns: NUM_RUNS });
	});
});
