/**
 * A parsed tree frozen, so an edit in place throws rather than leaving a node whose source no longer says what it
 * does. Only the nodes are frozen: the values a clause holds are the caller's own objects, which a parse never
 * writes to, so `isData` passes them over (every object or list the raw clause holds, what its depth check walked). A
 * node built on first read (a document's node for a value it holds twice) is frozen once built.
 */
import { isPlainObject } from './objects.js';

/** What a node built on first read keeps of how to freeze it: the key it builds, and what there is data. */
interface Lazy {
	readonly isData: (value: object, parent: object, key: string) => boolean,
	readonly key: string
}

const lazies = new WeakMap<object, Lazy>();

export function freezeTree<TTree extends object>(tree: TTree, isData: (value: object, parent: object, key: string) => boolean): TTree {
	const stack: object[] = [tree];

	while (stack.length > 0) {
		const node = stack.pop()!;

		if (Object.isFrozen(node)) continue;

		Object.freeze(node);

		const lazy = lazies.get(node);

		for (const key of Object.keys(node)) {
			if (key === lazy?.key) continue;

			const value = (node as Record<string, unknown>)[key];

			if (typeof value === 'object' && value !== null && (Array.isArray(value) || isPlainObject(value)) && !isData(value, node, key)) stack.push(value);
		}
	}

	return tree;
}

/** `node`, whose `key` is built on first read: what is built is frozen as the node is, once the node is. */
export function freezesWhenBuilt<TNode extends object>(node: TNode, key: string, isData: (value: object, parent: object, key: string) => boolean): TNode {
	lazies.set(node, { isData, key });

	return node;
}

/** What was built at `node`'s `key`, frozen if `node` is. */
export function frozenIfBuiltIn<TValue>(node: object, value: TValue): TValue {
	const lazy = lazies.get(node);

	if (lazy && Object.isFrozen(node) && typeof value === 'object' && value !== null) freezeTree(value, lazy.isData);

	return value;
}
