/**
 * What each node was parsed from, and how each tree was read, kept out of the tree's own fields: a node holds its
 * source only while it is the very object the parse built. A transform builds a new object for each node it changes and
 * for that node's ancestors, and a node spread from another, or built by hand, is a new object too, so it serialises
 * from its parts, never from a source that no longer says what it does.
 *
 * It sits in private fields of the node, as hidden as a WeakMap's entry and far cheaper to set. Those are one class's
 * own, so the store on `globalThis` under a `Symbol.for` key lets two copies of this major of the library (two builds,
 * two installs) share it: a tree one parses serialises exactly through the other.
 */
import type { SegmentResolver } from '../path.js';

/** One thing kept of each node. */
interface Kept<TValue> {
	get(node: object): TValue | undefined,
	set(node: object, value: TValue): unknown
}

/** What the copies share. Every 3.x calls both of each, so neither this shape nor the key may change. */
interface Store {
	options: Kept<TreeOptions>,
	sources: Kept<unknown>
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

/** Constructs to the object it is given, so a subclass's private fields land on that object. */
class Given {
	constructor(node: object) {
		return node;
	}
}

class NodeFields extends Given {
	#options: TreeOptions | undefined;
	#source: unknown;

	/** `node` with the fields; none where it is frozen without them: JavaScript is to refuse such an object new private fields. */
	static #of(node: object): NodeFields | undefined {
		if (#source in node) return node;

		return Object.isExtensible(node) ? new NodeFields(node) : undefined;
	}

	/** A store of these fields over its WeakMaps, which keep what they hold and take the nodes that can't be given fields. */
	static over({ options, sources }: Store): Store {
		return {
			options: {
				get: node => (#options in node ? node.#options : undefined) ?? options.get(node),
				set(node, value) {
					const fields = NodeFields.#of(node);

					if (fields) fields.#options = value;
					else options.set(node, value);
				}
			},
			sources: {
				get: node => (#source in node ? node.#source : undefined) ?? sources.get(node),
				set(node, value) {
					const fields = NodeFields.#of(node);

					if (fields) fields.#source = value;
					else sources.set(node, value);
				}
			}
		};
	}
}

const store: Store = (() => {
	const global = globalThis as Record<symbol, Store | undefined>;

	if (!global[STORE]) Object.defineProperty(globalThis, STORE, { value: { options: new WeakMap(), sources: new WeakMap() } });

	const shared = global[STORE]!;

	// A copy up to 3.4.2 makes it of WeakMaps too: replaced in place, they give that copy the fields as well.
	return shared.sources instanceof WeakMap ? Object.assign(shared, NodeFields.over(shared)) : shared;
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
