/**
 * The structural transforms' guarantees, fuzzed: each output parses (closure); a transform that changes nothing
 * returns the tree given (identity); what it leaves alone serialises as given, and its input is never written to
 * (exactness); and its output keeps the brand. What `split` and the projection algebra mean is checked against mongod
 * in test/mongod/structural.spec.ts.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ConditionNode, ElementMatchNode, FilterTree, ProjectionTree, UpdateTree } from '../index.js';

import { arbFilter, arbProjection, arbUpdate, cloneClause, isSameClause } from '../../testing/index.js';
import { flatten, isClauseError, isClauseTree, mapPaths, mergeProjections, moveEntry, narrowProjection, parseFilter, parseProjection, parseUpdate, pathMatcher, removeEntries, removeFromProjection, replaceClauses, serialize, serializeArrayFilters, setEntry, split, withoutOperator } from '../index.js';

const NUM_RUNS = 300;

type Tree = FilterTree | ProjectionTree | UpdateTree;

/** `run()`, or `undefined` where it refuses (with a ClauseError, never anything else). */
function accepted<T>(run: () => T): T | undefined {
	try {
		return run();
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return undefined;
	}
}

/** Asserts `output` parses as its grammar does, carries the brand, and that `input` still serialises as `raw`. */
function assertClosed(output: Tree, input: Tree, raw: unknown, extra?: unknown): void {
	assert.ok(isClauseTree(output), 'keeps the brand');
	assert.ok(isSameClause(serialize(input), raw), 'leaves its input as given');

	switch (output.kind) {
		case 'filter':
			parseFilter(serialize(output));
			break;
		case 'projection':
			parseProjection(serialize(output), { grammar: output.grammar });
			break;
		case 'update':
			parseUpdate(serialize(output), { arrayFilters: extra as unknown[] });
			break;
	}
}

/** Each key `tree` and `output` share at the top whose clause `output` kept as it was: it serialises as given. */
function assertKeptExact(output: FilterTree, input: FilterTree, raw: Record<string, unknown>): void {
	const written = serialize(output) as Record<string, unknown>;

	for (const clause of output.clauses) {
		if (!input.clauses.includes(clause)) continue;

		const key = clause.kind === 'field' || clause.kind === 'deferred' ? clause.path.raw : clause.kind === 'expr' ? '$expr' : clause.op;

		assert.ok(isSameClause(written[key], raw[key]), `'${key}' serialises as given`);
	}
}

/** Whether `condition` holds a clause of `op` in an element filter it holds (`$elemMatch`, through `$not` and `$all` too). */
function conditionHolds(condition: ConditionNode, op: string): boolean {
	const matchHolds = (match: ElementMatchNode) => (match.kind === 'filter' ? holdsOperator(match.filter, op) : conditionHolds(match.condition, op));

	if (condition.kind === 'equals') return false;

	return condition.ops.some((node) => {
		switch (node.op) {
			case '$all': return node.items.some(item => item.kind === 'elemMatch' && matchHolds(item.match));
			case '$elemMatch': return matchHolds(node.match);
			case '$not': return conditionHolds(node.condition, op);
			default: return false;
		}
	});
}

/** Whether `filter` holds a clause of `op`, `$expr` or another operator of a filter, wherever `withoutOperator` reaches: logical arms, element filters. */
function holdsOperator(filter: FilterTree, op: string): boolean {
	return filter.clauses.some((clause) => {
		switch (clause.kind) {
			case 'expr': return op === '$expr';
			case 'field': return conditionHolds(clause.condition, op);
			case 'logical': return clause.arms.some(arm => holdsOperator(arm, op));
			case 'operator': return clause.op === op;
			default: return false;
		}
	});
}

function isPicked(text: string, seed: number): boolean {
	let hash = seed;

	for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;

	return (hash & 1) === 1;
}

/** A stable choice of half the strings it is given. */
/** Renames to try on `raw`, a filter or update: one top-level field picked by `seed`, and the whole row prefixed. */
function renamesOf(raw: unknown, seed: number): { from: string, to: string }[][] {
	const keys = Object.entries(raw as object).flatMap(([key, value]) => (key.startsWith('$') ? (value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []) : [key]));
	const fields = [...new Set(keys.map(key => key.split('.')[0]!).filter(field => field !== '' && !field.startsWith('$')))];
	const picked = fields.find(field => isPicked(field, seed));

	return [...(picked ? [[{ from: picked, to: `moved.${picked}` }]] : []), [{ from: '', to: 'moved' }]];
}

const filters = arbFilter().filter(raw => accepted(() => parseFilter(raw)) !== undefined);

describe('structural transforms of a filter', () => {
	it('split: closed, exact, and the same tree when nothing is claimed', async () => {
		await fc.assert(fc.property(filters, fc.integer(), (raw, seed) => {
			const tree = parseFilter(raw);
			const none = split(tree, () => false);

			assert.equal(none.rest, tree);
			assert.equal(none.matched.clauses.length, 0);

			const parts = accepted(() => split(tree, clause => isPicked(JSON.stringify(clause), seed)));

			if (!parts) return;
			assertClosed(parts.matched, tree, raw);
			assertClosed(parts.rest, tree, raw);
			assertKeptExact(parts.rest, tree, raw);
		}), { numRuns: NUM_RUNS });
	});

	it('flatten: never refused, closed, and the same tree when there is nothing to fold', async () => {
		await fc.assert(fc.property(filters, (raw) => {
			const tree = parseFilter(raw);
			// It lifts clauses and adds none: it never refuses a filter a parse took.
			const flat = flatten(tree);

			assertClosed(flat, tree, raw);
			assertKeptExact(flat, tree, raw);
			assert.equal(flatten(flat), flat, 'a flat filter is its own flattening');
			if (!tree.clauses.some(clause => clause.kind === 'logical')) assert.equal(flat, tree);
		}), { numRuns: NUM_RUNS });
	});

	it('replaceClauses: closed, exact, and the same tree when each clause is kept', async () => {
		await fc.assert(fc.property(filters, fc.integer(), (raw, seed) => {
			const tree = parseFilter(raw);

			assert.equal(replaceClauses(tree, () => true, () => undefined), tree);
			assert.equal(replaceClauses(tree, () => true, clause => clause), tree);

			const dropped = accepted(() => replaceClauses(tree, path => isPicked(path.raw, seed), () => null));

			if (!dropped) return;
			assertClosed(dropped, tree, raw);
			assertKeptExact(dropped, tree, raw);
		}), { numRuns: NUM_RUNS });
	});

	it('mapPaths: closed, exact, and the same tree when no path moves', async () => {
		await fc.assert(fc.property(filters, fc.integer(), (raw, seed) => {
			const tree = parseFilter(raw);
			assert.equal(mapPaths(tree, []), tree);
			// A rename touching no path leaves the tree as it was, unless it reads what no path traces.
			const absent = accepted(() => mapPaths(tree, [{ from: 'zz_absent', to: 'zz_other' }]));

			if (absent) assert.equal(absent, tree);

			for (const renames of renamesOf(raw, seed)) {
				const moved = accepted(() => mapPaths(tree, renames));

				if (!moved) continue;
				assertClosed(moved, tree, raw);
				assertKeptExact(moved, tree, raw);
			}
		}), { numRuns: NUM_RUNS });
	});

	it('withoutOperator: closed, and the same tree when the filter has none', async () => {
		await fc.assert(fc.property(filters, fc.constantFrom('$comment', '$where', '$expr', '$jsonSchema', '$text', '$sampleRate'), (raw, op) => {
			const tree = parseFilter(raw);
			const without = accepted(() => withoutOperator(tree, op));

			if (!without) return;
			// Read from the tree: a JSON text drops an undefined value, which the driver sends as null.
			if (!holdsOperator(tree, op)) assert.equal(without, tree);
			assertClosed(without, tree, raw);
			assert.ok(!holdsOperator(without, op), `no ${op} is left`);
		}), { numRuns: NUM_RUNS });
	});
});

const updates = arbUpdate().filter(({ arrayFilters, update }) => accepted(() => parseUpdate(update, { arrayFilters })) !== undefined && !Array.isArray(update));

describe('structural transforms of an update', () => {
	it('removeEntries, setEntry, moveEntry, withoutOperator and mapPaths: closed, exact, the same tree on a no-op', async () => {
		await fc.assert(fc.property(updates, fc.integer(), ({ arrayFilters, update }, seed) => {
			const tree = parseUpdate(update, { arrayFilters }) as Extract<UpdateTree, { form: 'operators' }>;
			const filtersOf = (output: UpdateTree) => (output.form === 'operators' ? serializeArrayFilters(output.arrayFilters) : []);

			assert.equal(removeEntries(tree, () => false), tree);
			assert.equal(withoutOperator(tree, '$notThere'), tree);
			assert.equal(mapPaths(tree, []), tree);

			const outputs = [
				accepted(() => removeEntries(tree, pathMatcher(tree.clauses.flatMap(({ entries }) => entries.map(({ path }) => path)).filter(path => isPicked(path.raw, seed))))),
				accepted(() => setEntry(tree, { op: '$set', path: 'zz_added', value: seed })),
				accepted(() => withoutOperator(tree, tree.clauses[0]?.op ?? '$set')),
				...renamesOf(update, seed).map(renames => accepted(() => mapPaths(tree, renames)))
			];
			const first = tree.clauses[0]?.entries[0];

			if (first && tree.clauses[0]!.op === '$set') outputs.push(accepted(() => moveEntry(tree, { op: '$set', path: first.path }, '$setOnInsert')));

			for (const output of outputs) {
				if (output) assertClosed(output, tree, update, filtersOf(output));
			}
		}), { numRuns: NUM_RUNS });
	});
});

const projections = arbProjection().filter(raw => accepted(() => parseProjection(raw)) !== undefined);

/** A projection some of whose fields are written inside nested objects, which `arbProjection` never makes. */
const nestedProjections = fc.boolean().chain((isKeeping) => {
	const leaf: fc.Arbitrary<unknown> = isKeeping ? fc.constantFrom(1, 1, { $slice: 2 }, { $meta: 'textScore' }) : fc.constant(0);
	const { object } = fc.letrec<{ object: Record<string, unknown> }>(tie => ({
		object: fc.dictionary(fc.constantFrom('a', 'b', 'c'), fc.oneof({ maxDepth: 2 }, leaf, tie('object')), { maxKeys: 3, minKeys: 1, noNullPrototype: true })
	}));

	return object;
});

/** `raw` with each nested object's fields as dotted paths. */
function dotted(raw: object, at = ''): Record<string, unknown> {
	return Object.fromEntries(Object.entries(raw).flatMap(([key, value]: [string, unknown]) => {
		const path = at ? `${at}.${key}` : key;
		const isNested = typeof value === 'object' && value !== null && !Object.keys(value)[0]?.startsWith('$');

		return isNested ? Object.entries(dotted(value, path)) : [[path, value]];
	}));
}

describe('the projection algebra', () => {
	it('merge, narrow and remove: closed, and the same tree on a no-op', async () => {
		await fc.assert(fc.property(projections, projections, fc.integer(), (rawA, rawB, seed) => {
			const a = parseProjection(rawA);
			const b = parseProjection(rawB);
			const merged = accepted(() => mergeProjections(a, a));
			const narrowed = accepted(() => narrowProjection(a, a));

			if (merged) assert.equal(merged, a, 'merged with itself, the same tree');
			if (narrowed) assert.equal(narrowed, a, 'narrowed by itself, the same tree');
			if (accepted(() => removeFromProjection(a, [])) !== undefined) assert.equal(removeFromProjection(a, []), a);

			const outputs: (ProjectionTree | undefined)[] = [
				accepted(() => mergeProjections(a, b)),
				accepted(() => narrowProjection(a, b)),
				accepted(() => removeFromProjection(a, Object.keys(rawB).filter(key => isPicked(key, seed))))
			];

			for (const output of outputs) {
				if (output) assertClosed(output, a, rawA);
			}

			assert.ok(isSameClause(serialize(b), rawB), 'leaves its other input as given');
		}), { numRuns: NUM_RUNS });
	});

	it('reads a nested projection as the same one written with dotted paths', async () => {
		const shown = (run: () => ProjectionTree) => {
			const output = accepted(run);

			return output && { fields: dotted(serialize(output)), mode: output.mode };
		};

		await fc.assert(fc.property(nestedProjections, nestedProjections, (rawA, rawB) => {
			const [a, b] = [parseProjection(rawA), parseProjection(rawB)];
			const [flatA, flatB] = [parseProjection(dotted(rawA)), parseProjection(dotted(rawB))];

			assert.deepEqual(shown(() => mergeProjections(a, b)), shown(() => mergeProjections(flatA, flatB)));
			assert.deepEqual(shown(() => narrowProjection(a, b)), shown(() => narrowProjection(flatA, flatB)));
			assert.deepEqual(shown(() => removeFromProjection(a, Object.keys(rawB))), shown(() => removeFromProjection(flatA, Object.keys(rawB))));
		}), { numRuns: NUM_RUNS });
	});

	it('leaves the clause trees it is given as they were', async () => {
		await fc.assert(fc.property(projections, projections, (rawA, rawB) => {
			const before = cloneClause([rawA, rawB]);

			accepted(() => mergeProjections(parseProjection(rawA), parseProjection(rawB)));
			accepted(() => narrowProjection(parseProjection(rawA), parseProjection(rawB)));
			assert.ok(isSameClause([rawA, rawB], before));
		}), { numRuns: 100 });
	});
});
