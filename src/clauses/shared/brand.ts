/**
 * The brand a tree's root carries: a non-enumerable `Symbol.for('mongo-typed.tree')` holding the major version that
 * made it. `Symbol.for` makes two copies of the library (two builds, two installs) read one another's trees; the
 * version keeps a tree of another major from passing. Only the library's parses and transforms brand: a tree built by
 * hand, or spread from a branded one, carries none, and every public function taking a tree refuses it ({@link assertTree}).
 * A parse brands an update's array filters too, the entries it passed over included.
 */
import type { ArrayFilterEntry, SkippedArrayFilterNode } from '../update/nodes.js';
import type { TreeOptions } from './raw.js';

import { optionsOf, readWith } from './raw.js';

export const TREE_BRAND: unique symbol = Symbol.for('mongo-typed.tree') as never;
export const TREE_VERSION = 3;

/** The grammars a branded root is of, as the refusal of anything else names them. */
export type TreeGrammar = 'array filter' | 'document' | 'expression' | 'filter' | 'projection' | 'update';

/**
 * A tree handed where a plain clause is read, at the top or inside it: read as data, its fields (`clauses`, `kind`,
 * `entries`) would make a clause no one wrote, so a parse refuses it. A `TypeError`, a programmer's mistake.
 */
export class TreeAsClause extends TypeError {
	override name = 'TypeError';
}

/** The kinds an expression's root is of: a later 3.x's new kind is none of them, and no tree this one reads. */
const expressionKinds: ReadonlySet<unknown> = new Set(['array', 'document', 'fieldRef', 'operator', 'value', 'variable']);

function arrayFiltersOf(tree: object): readonly ArrayFilterEntry[] {
	const { arrayFilters, kind } = tree as { arrayFilters?: readonly ArrayFilterEntry[], kind?: unknown };

	return kind === 'update' && arrayFilters ? arrayFilters : [];
}

/** `run`'s result, a tree it meets where it reads a plain clause ({@link TreeAsClause}) refused in the name of `caller`. */
export function asCaller<TResult>(caller: string, run: () => TResult): TResult {
	try {
		return run();
	} catch (error) {
		throw error instanceof TreeAsClause ? new TreeAsClause(`${caller}: ${error.message}`) : error;
	}
}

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

function brand<TTree extends object>(tree: TTree): TTree {
	if (!isBranded(tree)) Object.defineProperty(tree, TREE_BRAND, { value: TREE_VERSION });

	return tree;
}

/** `value` as a refusal names what it was handed: a tree by its grammar, anything else by its kind. */
export function described(value: unknown): string {
	const grammar = grammarOf(value);

	if (grammar !== undefined) return `a parsed ${grammar} tree`;
	if (value === null || value === undefined) return String(value);
	if (Array.isArray(value)) return 'an array';
	if (typeof value !== 'object') return `a ${typeof value}`;
	if (isBranded(value)) return unknownKind(value);

	const version = (value as Record<symbol, unknown>)[TREE_BRAND];

	if (version !== undefined) return `a tree of mongo-typed ${String(version)}`;

	return 'an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)';
}

/** `tree` as a public parse gives it: read with `options`, and branded, its array filters too. */
export function finished<TTree extends object>(tree: TTree, options: TreeOptions): TTree {
	for (const entry of arrayFiltersOf(tree)) brand(entry);

	return brand(readWith(tree, options));
}

/**
 * The grammar of the tree `value` is, or `undefined` where it carries no brand of this major, or is of a kind (or an
 * update of a form) this copy doesn't know: a later 3.x's, which it can't read.
 */
export function grammarOf(value: unknown): TreeGrammar | undefined {
	if (!isBranded(value)) return undefined;
	if ('identifier' in value) return 'array filter';

	const { form, kind } = value as { form?: unknown, kind?: unknown };

	switch (kind) {
		case 'filter': return 'filter';
		case 'item': return 'document';
		case 'projection': return 'projection';
		case 'update': return form === 'operators' || form === 'pipeline' ? 'update' : undefined;
		default: return expressionKinds.has(kind) ? 'expression' : undefined;
	}
}

/** Whether `value` carries a tree brand, of this major or another: what no plain clause holds. */
export function holdsBrand(value: object): boolean {
	return (value as Record<symbol, unknown>)[TREE_BRAND] !== undefined;
}

export function isBranded(value: unknown): value is object {
	return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[TREE_BRAND] === TREE_VERSION;
}

/**
 * Whether `entry` is an array filter a parse passed over (a `null` or `undefined`): branded, as this copy's parse makes
 * it, or unbranded of exactly the shape 2.0.0's parse made, `{ kind: 'skipped', value }` and nothing else. Such an
 * entry writes only `null` or `undefined`, which mongod passes over, so the shape alone is safe to take.
 */
export function isSkippedEntry(entry: unknown): entry is SkippedArrayFilterNode {
	if (typeof entry !== 'object' || entry === null || (entry as { kind?: unknown }).kind !== 'skipped') return false;
	if (isBranded(entry)) return true;

	const { value } = entry as { value?: unknown };
	const prototype: unknown = Object.getPrototypeOf(entry);
	const keys = Reflect.ownKeys(entry);

	return (value === null || value === undefined) && (prototype === Object.prototype || prototype === null)
		&& keys.length === 2 && keys.includes('kind') && keys.includes('value');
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

	for (const entry of arrayFiltersOf(output)) if (!old.has(entry)) brand(entry);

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

	const isSame = (a: TreeOptions, b: TreeOptions) => a.resolve === b.resolve && a.outerDepth === b.outerDepth && a.upsert === b.upsert && a.ignoreUndefined === b.ignoreUndefined
		&& (a.variables ?? []).length === (b.variables ?? []).length && (a.variables ?? []).every(name => b.variables?.includes(name));

	if (others.every(each => isSame(first, each))) return first;

	const all = [first, ...others];
	const variables = [...new Set(all.flatMap(each => each.variables ?? []))];
	const outerDepth = Math.max(...all.map(each => each.outerDepth ?? 0));

	return {
		...(outerDepth > 0 && { outerDepth }),
		...(all.every(each => each.resolve === first.resolve) && first.resolve && { resolve: first.resolve }),
		...(all.some(each => each.upsert) && { upsert: true }),
		...(all.every(each => each.ignoreUndefined) && { ignoreUndefined: true }),
		...(variables.length > 0 && { variables })
	};
}

/** A branded `node` of a kind this copy doesn't know, named for a refusal: a later 3.x's, never read as another. */
export function unknownKind(node: object): string {
	const { form, kind } = node as { form?: unknown, kind?: unknown };

	if (kind === 'skipped') return 'an array filter entry a parse passed over';

	return kind === 'update' ? `an update of unknown form '${String(form)}'` : `an unknown tree kind '${String(kind)}'`;
}

/**
 * Refuses a node met inside a tree whose `by` (its `kind`, or the `op` or `form` that tells it apart) this copy doesn't
 * know: a later 3.x's, never written or read as another.
 */
export function unknownNode(node: unknown, by: 'form' | 'kind' | 'op' = 'kind'): never {
	throw new TypeError(`unknown tree ${by} '${String((node as Record<string, unknown>)[by])}'`);
}
