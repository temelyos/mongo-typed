/**
 * The brand a tree's root carries: a non-enumerable `Symbol.for('mongo-typed.tree')` holding the major version that
 * made it. `Symbol.for` makes two copies of the library (two builds, two installs) read one another's trees; the
 * version keeps a tree of another major from passing. Only the library's parses and transforms brand: a tree built by
 * hand, or spread from a branded one, carries none, and every public function taking a tree refuses it ({@link assertTree}).
 */
import type { ArrayFilterEntry } from '../update/nodes.js';
import type { TreeOptions } from './raw.js';

import { optionsOf, readWith } from './raw.js';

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

/** `tree` as a public parse gives it: read with `options`, and branded, its array filters too. */
export function finished<TTree extends object>(tree: TTree, options: TreeOptions): TTree {
	for (const entry of arrayFiltersOf(tree)) if (!('kind' in entry)) brand(entry);

	return brand(readWith(tree, options));
}

/** The grammars a branded root is of, as the refusal of anything else names them. */
export type TreeGrammar = 'array filter' | 'document' | 'expression' | 'filter' | 'projection' | 'update';

/**
 * Refuses `value` unless it is a tree of one of `grammars` (of any, where none is named) that this major made: what a
 * cast or a JS caller hands past the types. A `TypeError`, as a programmer's mistake, never a `ClauseError`.
 */
export function assertTree(caller: string, value: unknown, ...grammars: readonly TreeGrammar[]): void {
	const grammar = grammarOf(value);

	if (grammar !== undefined && (grammars.length === 0 || grammars.includes(grammar))) return;

	const named = grammars.length > 1 ? `${grammars.slice(0, -1).join(', ')} or ${grammars.at(-1)}` : grammars[0];

	throw new TypeError(`${caller}: expected a parsed ${named === undefined ? 'tree' : `${named} tree`}, got ${described(value)}`);
}

/** `value` as a refusal names what it was handed: a tree by its grammar, anything else by its kind. */
export function described(value: unknown): string {
	const grammar = grammarOf(value);

	if (grammar !== undefined) return `a parsed ${grammar} tree`;
	if (value === null || value === undefined) return String(value);
	if (Array.isArray(value)) return 'an array';
	if (typeof value !== 'object') return `a ${typeof value}`;

	const version = (value as Record<symbol, unknown>)[TREE_BRAND];

	if (version !== undefined) return `a tree of mongo-typed ${String(version)}`;

	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null ? 'a plain object' : 'an object no parse made';
}

/** The grammar of the tree `value` is, or `undefined` where it carries no brand of this major. */
export function grammarOf(value: unknown): TreeGrammar | undefined {
	if (!isBranded(value)) return undefined;
	if ('identifier' in value) return 'array filter';

	switch ((value as { kind?: unknown }).kind) {
		case 'filter': return 'filter';
		case 'item': return 'document';
		case 'projection': return 'projection';
		case 'update': return 'update';
		default: return 'expression';
	}
}

export function isBranded(value: unknown): value is object {
	return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[TREE_BRAND] === TREE_VERSION;
}

/**
 * `output` as a transform gives it: read as its inputs were (see {@link sharedOptions}), and carrying the brand where
 * each of `inputs` does. An input is never written to, so only `output` is branded, and an update's array filters new
 * to it; what it shares with an input stays as it is.
 */
export function kept<TTree extends object>(output: TTree, ...inputs: readonly object[]): TTree {
	if (inputs.includes(output)) return output;
	readWith(output, sharedOptions(inputs));
	if (!inputs.every(isBranded)) return output;

	const old = new Set<object>(inputs.flatMap(arrayFiltersOf));

	for (const entry of arrayFiltersOf(output)) if (!('kind' in entry) && !old.has(entry)) brand(entry);

	return brand(output);
}

/**
 * How a tree made of `inputs` is read: as each was where they agree. Where they don't, without a schema (no one of
 * theirs reads the others' paths), with every variable any binds (the statement they run in binds them all), and as
 * deep as the deepest sits.
 */
function sharedOptions(inputs: readonly object[]): TreeOptions {
	const [first, ...others] = inputs.map(optionsOf);

	if (!first) return {};

	const isSame = (a: TreeOptions, b: TreeOptions) => a.resolve === b.resolve && a.outerDepth === b.outerDepth && a.upsert === b.upsert
		&& (a.variables ?? []).length === (b.variables ?? []).length && (a.variables ?? []).every(name => b.variables?.includes(name));

	if (others.every(each => isSame(first, each))) return first;

	const all = [first, ...others];
	const variables = [...new Set(all.flatMap(each => each.variables ?? []))];
	const outerDepth = Math.max(...all.map(each => each.outerDepth ?? 0));

	return {
		...(outerDepth > 0 && { outerDepth }),
		...(all.every(each => each.resolve === first.resolve) && first.resolve && { resolve: first.resolve }),
		...(all.some(each => each.upsert) && { upsert: true }),
		...(variables.length > 0 && { variables })
	};
}
