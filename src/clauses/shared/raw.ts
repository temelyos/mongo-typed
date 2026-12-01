/**
 * What each node was parsed from, and how each tree was read, kept beside the tree rather than in it: a node holds its
 * source only while it is the very object the parse built. A transform builds a new object for each node it changes and
 * for that node's ancestors, and a node spread from another, or built by hand, is a new object too, so it serialises
 * from its parts, never from a source that no longer says what it does.
 *
 * The store sits on `globalThis` under a `Symbol.for` key, so two copies of this major of the library (two builds, two
 * installs) share it: a tree one parses serialises exactly through the other.
 */
import type { SegmentResolver } from '../path.js';

interface Store {
	readonly options: WeakMap<object, TreeOptions>,
	readonly sources: WeakMap<object, unknown>
}

/** How a tree was read: what a transform reads the clauses and paths it adds by. */
export interface TreeOptions {
	/** A key holding `undefined` is read as absent, outside a condition (`UpdateParseOptions.ignoreUndefined`). */
	readonly ignoreUndefined?: boolean,
	/** How many levels sit above the tree (`parseFilter`'s `outerDepth`). */
	readonly outerDepth?: number,
	readonly resolve?: SegmentResolver,
	/** The update upserts: the row it may insert is held to a document's depth. */
	readonly upsert?: boolean,
	readonly variables?: readonly string[]
}

const STORE = Symbol.for('mongo-typed.3.sources');

const store: Store = (() => {
	const global = globalThis as Record<symbol, Store | undefined>;

	if (!global[STORE]) Object.defineProperty(globalThis, STORE, { value: { options: new WeakMap(), sources: new WeakMap() } });

	return global[STORE]!;
})();

const none: TreeOptions = {};

/** How `tree` was read, or how the tree a transform made it from was. */
export function optionsOf(tree: object): TreeOptions {
	return store.options.get(tree) ?? none;
}

/** `node`, remembered as parsed from `raw`. */
export function parsedFrom<const TNode extends object>(node: TNode, raw: unknown): TNode {
	if (raw !== undefined) store.sources.set(node, raw);

	return node;
}

/** `tree`, remembered as read with `options`. */
export function readWith<TTree extends object>(tree: TTree, options: TreeOptions): TTree {
	if (options !== none) store.options.set(tree, options);

	return tree;
}

/** What `node` was parsed from, while it is untouched since its parse. */
export function sourceOf<TRaw = unknown>(node: object): TRaw | undefined {
	return store.sources.get(node) as TRaw | undefined;
}
