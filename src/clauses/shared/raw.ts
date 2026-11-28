/**
 * What each node was parsed from, kept beside the tree rather than in it: a node holds its source only while it is the
 * very object the parse built. A transform builds a new object for each node it changes and for that node's ancestors,
 * and a node spread from another, or built by hand, is a new object too, so it serialises from its parts, never from a
 * source that no longer says what it does.
 */
const sources = new WeakMap<object, unknown>();

/** `node`, remembered as parsed from `raw`. */
export function parsedFrom<const TNode extends object>(node: TNode, raw: unknown): TNode {
	if (raw !== undefined) sources.set(node, raw);

	return node;
}

/** What `node` was parsed from, while it is untouched since its parse. */
export function sourceOf<TRaw = unknown>(node: object): TRaw | undefined {
	return sources.get(node) as TRaw | undefined;
}
