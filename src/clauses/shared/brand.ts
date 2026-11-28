/**
 * The brand a tree's root carries: a non-enumerable `Symbol.for('mongo-typed.tree')` holding the major version that
 * made it. `Symbol.for` makes two copies of the library (two builds, two installs) read one another's trees; the
 * version keeps a tree of another major from passing. Only the library's parses and transforms brand: a tree built by
 * hand, or spread from a branded one, carries none.
 */
import type { ArrayFilterEntry } from '../update/nodes.js';

export const TREE_BRAND: unique symbol = Symbol.for('mongo-typed.tree') as never;
export const TREE_VERSION = 2;

function arrayFiltersOf(tree: object): readonly ArrayFilterEntry[] {
	const { arrayFilters, kind } = tree as { arrayFilters?: readonly ArrayFilterEntry[], kind?: unknown };

	return kind === 'update' && arrayFilters ? arrayFilters : [];
}

function brand<TTree extends object>(tree: TTree): TTree {
	if (!isBranded(tree)) Object.defineProperty(tree, TREE_BRAND, { value: TREE_VERSION });

	return tree;
}

/** `tree` branded as a parse's, an update's array filters with it. */
export function branded<TTree extends object>(tree: TTree): TTree {
	for (const entry of arrayFiltersOf(tree)) if (!('kind' in entry)) brand(entry);

	return brand(tree);
}

export function isBranded(value: unknown): value is object {
	return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[TREE_BRAND] === TREE_VERSION;
}

/**
 * `output` carrying the brand where each of `inputs` does: a transform's result keeps it. An input is never written
 * to, so only `output` is branded, and an update's array filters new to it; what it shares with an input stays as it is.
 */
export function kept<TTree extends object>(output: TTree, ...inputs: readonly object[]): TTree {
	if (inputs.includes(output) || !inputs.every(isBranded)) return output;

	const old = new Set<object>(inputs.flatMap(arrayFiltersOf));

	for (const entry of arrayFiltersOf(output)) if (!('kind' in entry) && !old.has(entry)) brand(entry);

	return brand(output);
}
