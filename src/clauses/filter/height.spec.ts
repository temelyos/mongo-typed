/**
 * `and()` and `or()` read each arm's height from its tree, never writing it out: the refusals are 3.1.0's, at the same
 * depths, for trees as parsed, rebuilt from their parts (`canonical`), changed by a transform, and folded already.
 * `before` is 3.1.0's check: each arm written out and walked, as deep as the fold sits.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FilterTree } from '../index.js';

import { accepted } from '../../../test/and-in-place-cases.js';
import { arbFilter } from '../../testing/index.js';
import { and, canonical, flatten, isClauseError, mapPaths, mapValues, MAX_DEPTH, or, parseFilter, pathMatcher, replaceClauses, serialize, split, withoutOperator } from '../index.js';
import { optionsOf } from '../shared/raw.js';
import { assertDepth } from '../shared/walk.js';
import { filterHeight } from './height.js';
import { serializeFilter } from './serialize.js';

type Raw = Record<string, unknown>;

/**
 * 3.1.0's `and()` and `or()`: where they fold (`and()` past its empty filters, `or()` with none empty and more than
 * one), each arm written out and walked two levels below the deepest of theirs; then the fold.
 */
function before(fold: typeof and, filters: readonly FilterTree[]): FilterTree {
	const arms = fold === and ? filters.filter(filter => filter.clauses.length > 0) : filters;
	const isFolded = arms.length > 1 && arms.every(filter => filter.clauses.length > 0);
	const outer = Math.max(0, ...arms.map(filter => optionsOf(filter).outerDepth ?? 0));

	if (isFolded) for (const filter of arms) assertDepth(serializeFilter(filter), '', 'filter', outer + 2);

	return fold(...filters);
}

/** How many objects and lists deep `raw` nests, each one level: measured anew, nothing kept. */
function heightOf(raw: unknown): number {
	if (Array.isArray(raw)) return 1 + Math.max(0, ...raw.map(heightOf));
	if (raw instanceof Map) return 1 + Math.max(0, ...[...raw.values()].map(heightOf));
	if (raw !== null && typeof raw === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(raw) as object)) return 1 + Math.max(0, ...Object.values(raw).map(heightOf));

	return 0;
}

/** What `run` did: its result written out, or the refusal's code and words. */
function outcome(run: () => FilterTree): string {
	try {
		return JSON.stringify(serialize(run()));
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return `${error.code}: ${error.message}`;
	}
}

const nested = (levels: number): unknown => (levels === 0 ? 1 : [nested(levels - 1)]);

/** Wrappers, each nesting a filter deeper by a fixed count of levels, through every node a height is read from. */
const WRAPPERS: readonly ((filter: Raw) => Raw)[] = [
	filter => ({ $and: [filter] }),
	filter => ({ $or: [filter, { name: 'x' }] }),
	filter => ({ $nor: [filter], qty: { $in: [1, [2, [3]]] } }),
	filter => ({ lines: { $elemMatch: filter } }),
	filter => ({ lines: { $all: [{ $elemMatch: filter }] } }),
	filter => ({ lines: { $not: { $elemMatch: filter } }, tags: { $all: [['a']] } }),
	filter => ({ $and: [{ qty: { $gt: 1, $lt: [[2]] } }, filter], total: [[1]] })
];

const BASES: readonly Raw[] = [
	{ name: 'x' },
	{ 'owner.name': 'x', 'owner.qty': { $gt: [[1]] }, 'tags.0': [1] },
	{ total: { $gt: 1, $in: [1, 2] } },
	{ $or: [{ code: 1 }, { notes: [1, [2]] }] },
	{ owner: { $elemMatch: { $gte: 1, $lt: 9 } } },
	{ $expr: { $gt: ['$total', { $add: [1, { $multiply: [2, 3] }] }] } }
];

/** A filter, `outer` levels down, as deep as `target` or a few levels short, through the WRAPPERS `kinds` picks. */
const deepFilters = fc.record({
	base: fc.constantFrom(...BASES),
	kinds: fc.array(fc.nat(WRAPPERS.length - 1), { maxLength: 110, minLength: 110 }),
	outer: fc.integer({ max: 4, min: 0 }),
	pad: fc.nat(3),
	target: fc.integer({ max: MAX_DEPTH.filter + 2, min: MAX_DEPTH.filter - 12 })
}).map(({ base, kinds, outer, pad, target }) => {
	let raw: Raw = base;

	for (const kind of kinds) {
		const next = WRAPPERS[kind]!(raw);

		if (heightOf(next) > target) break;
		raw = next;
	}

	const left = target - heightOf(raw);

	// A value nesting as deep as the levels left, beside the rest.
	if (left > 1 && pad > 0) raw = { ...raw, v: nested(Math.min(left - 1, MAX_DEPTH.filter)) };

	return { outer, raw };
}).filter(({ outer, raw }) => {
	try {
		parseFilter(raw, { outerDepth: outer });
		return true;
	} catch (error) {
		if (isClauseError(error)) return false;
		throw error;
	}
});

/**
 * `raw` parsed `outer` levels down, its clauses below `lines`, `owner` and `tags` deferred or not, and each of those
 * rebuilt from its parts or changed by a transform: what `and()` may be handed.
 */
function variants(raw: Raw, outer = 0): FilterTree[] {
	const trees = [parseFilter(raw, { outerDepth: outer })];
	const deferred = accepted(() => parseFilter(raw, { defer: { match: pathMatcher(['lines', 'owner', 'tags'], { relation: 'within' }) }, outerDepth: outer }));

	if (deferred) trees.push(deferred);

	return trees.flatMap((tree) => {
		const changes = [
			() => canonical(tree),
			() => mapValues(tree, pathMatcher(['name'], { relation: 'within' }), () => 'y'),
			() => mapValues(tree, pathMatcher(['lines.name', 'qty'], { relation: 'within' }), () => 7),
			() => replaceClauses(tree, pathMatcher(['name', 'lines.name']), () => ({ and: [parseFilter({ name: [['y']] })] })),
			() => mapPaths(tree, [{ from: 'total', to: 'sum' }]),
			() => withoutOperator(tree, ['$comment', '$expr', '$jsonSchema', '$where']),
			() => flatten(tree),
			() => split(tree, clause => clause.kind === 'field' && ['name', 'qty'].includes(clause.path.raw)).matched,
			() => split(tree, clause => clause.kind === 'field' && ['name', 'qty'].includes(clause.path.raw)).rest,
			() => split(tree, clause => clause.kind === 'deferred').rest
		];

		return [tree, ...changes.map(change => accepted(change)).filter(each => each !== undefined)];
	});
}

describe('a filter\'s height, read from its tree', () => {
	it('is the height of what it writes out: drawn filters, as parsed and deferred, rebuilt and changed', async () => {
		await fc.assert(fc.property(arbFilter(), (raw) => {
			if (!accepted(() => parseFilter(raw))) return;

			for (const each of variants(raw)) assert.equal(filterHeight(each), heightOf(serializeFilter(each)));
		}), { numRuns: 300 });
	});

	it('is the height of what it writes out: deep filters, and folds of them', async () => {
		await fc.assert(fc.property(deepFilters, ({ outer, raw }) => {
			for (const each of variants(raw, outer)) {
				assert.equal(filterHeight(each), heightOf(serializeFilter(each)));
			}
		}), { numRuns: 100 });
	});
});

describe('and() and or() refuse at the depths they did', () => {
	it('drawn deep filters, as parsed, rebuilt and changed, paired with each other: as 3.1.0 refused', async () => {
		await fc.assert(fc.property(deepFilters, deepFilters, (left, right) => {
			const lefts = variants(left.raw, left.outer);
			const rights = variants(right.raw, right.outer);

			for (const a of lefts) {
				for (const b of [rights[0]!, rights.at(-1)!]) {
					for (const fold of [and, or]) {
						assert.equal(outcome(() => fold(a, b)), outcome(() => before(fold, [a, b])));
						// A fold of folds reads the inner fold's height from its parts.
						assert.equal(outcome(() => fold(and(a, b), b)), outcome(() => before(fold, [before(and, [a, b]), b])));
					}
				}
			}
		}), { numRuns: 60 });
	});

	it('takes an arm exactly as deep as fits two levels below the deepest of theirs, and refuses one a level deeper', () => {
		for (const outer of [0, 1, 3]) {
			// The arm's own object and its field's lists: 1 + levels; two levels and `outer` above.
			const fits = MAX_DEPTH.filter - 2 - outer - 1;

			for (const levels of [fits, fits + 1]) {
				const beside = parseFilter({ name: 'x' }, { outerDepth: outer });

				for (const tree of variants({ v: nested(levels) }).filter(each => each.clauses.length > 0)) {
					for (const fold of [and, or]) {
						const result = outcome(() => fold(tree, beside));

						assert.equal(result, outcome(() => before(fold, [tree, beside])));
						assert.equal(result.startsWith('NestingDepth'), levels > fits, `${levels} levels, ${outer} above`);
					}
				}
			}
		}
	});

	it('refuses with the words it did', () => {
		const deep = parseFilter({ v: nested(MAX_DEPTH.filter - 2) });

		assert.throws(() => and(deep, parseFilter({ a: 1 })), { code: 'NestingDepth', message: `The clause nests more than ${MAX_DEPTH.filter} levels deep`, path: '' });
	});
});
