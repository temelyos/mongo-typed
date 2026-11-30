import type { DocumentNode, DocumentTree } from './nodes.js';

import { ClauseError } from '../errors.js';
import { childPath, FieldPath, Segment, SegmentResolver } from '../path.js';
import { bsonType, isPlainObject, ownEntries } from '../shared/objects.js';
import { parsedFrom } from '../shared/raw.js';
import { assertIdValue, assertRowValue, valueKind } from '../shared/values.js';
import { copyChecked } from '../shared/walk.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/**
 * Refuses a key a stored document may not hold, in `value` at `path`: at its top, a field of the row, an unsafe one or a
 * `$`-prefixed one (which a replacement may not hold); in its `_id`, a `$`-prefixed one outside a DBRef. Every other
 * key is data, as mongod stores it.
 */
function assertStorable(value: unknown, path: FieldPath): void {
	if (path.segments.length > 0) {
		assertRowValue(path, value);
		return;
	}
	if (valueKind(value) !== 'object') return;

	for (const [key, item] of ownEntries(value as object)) {
		if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', key, `A document may not name a field '${key}'`);
		if (key.startsWith('$')) throw new ClauseError('OperatorSegment', key, `The dollar ($) prefixed field '${key}' in '${key}' is not valid for storage`);
		if (key === '_id') assertIdValue(item, key);
	}
}

/** `node` with `key` built by `build` the first time it is read. */
function lazily<TNode extends object>(node: TNode, key: keyof TNode & string, build: () => unknown): TNode {
	let built: unknown;
	let isBuilt = false;

	Object.defineProperty(node, key, {
		configurable: true,
		enumerable: true,
		get: () => {
			if (!isBuilt) {
				built = build();
				isBuilt = true;
			}
			return built;
		}
	});

	return node;
}

/**
 * `raw` read as a document to insert. Refuses anything but a plain object at its root, an `_id` that is a list or a
 * regex or holds a `$`-prefixed key outside a DBRef, a field of the row named `__proto__`, `constructor`, `prototype` or
 * with a leading `$`, and nesting past 180 levels. Below its fields, a value may hold any key, kept as its own data.
 * Every key is one segment, dots and all; `resolve` reads a key as a schema names it (a field or a record key).
 */
export function parseDocumentTree(given: unknown, options: { resolve?: SegmentResolver } = {}): DocumentTree {
	if (!isPlainObject(given)) throw new ClauseError('InvalidClause', '', `A document must be an object, got ${bsonType(given)}`);

	// The document read is a copy: its values are the tree's own.
	const raw = copyChecked(given, '', 'document') as Record<string, unknown>;

	const id = raw['_id'];

	if (Array.isArray(id)) throw new ClauseError('InvalidClause', '_id', 'The \'_id\' value cannot be of type array');
	if (id instanceof RegExp) throw new ClauseError('InvalidClause', '_id', 'The \'_id\' value cannot be of type regex');

	const root: FieldPath = options.resolve ? { field: '', isDeclared: true, raw: '', segments: [] } : { field: '', raw: '', segments: [] };

	return { kind: 'item', root: readNode(raw, root, [], options.resolve) as DocumentTree['root'] };
}

/**
 * `value` read at `path` as a document's node; `prefix` is the path's segments as a schema reads them. Its keys are
 * checked whole and at once, each node once. A node the value holds again, as server code may share one, has its
 * children read only when first asked for, so a list shared down many levels costs only what is read of it.
 */
export function readNode(value: unknown, path: FieldPath, prefix: readonly string[], resolve?: SegmentResolver, read?: WeakSet<object>): DocumentNode {
	if (!read) assertStorable(value, path);

	const kind = valueKind(value);

	if (kind === 'leaf') return { kind: 'value', path, value };

	const seen = read ?? new WeakSet<object>();
	const isAgain = seen.has(value as object);

	seen.add(value as object);

	// A node read again is read afresh below, so its first occurrence there is read at once.
	const below = isAgain ? new WeakSet<object>() : seen;

	if (kind === 'array') {
		const items = () => (value as unknown[]).map((item, index) => {
			const at = childPath(path, { index, kind: 'index', text: String(index) }, resolve?.(prefix, String(index)).isDeclared);

			return readNode(item, at, [...prefix, String(index)], resolve, below);
		});
		const node = { items: [] as DocumentNode[], kind: 'array' as const, path };

		return parsedFrom(isAgain ? lazily(node, 'items', items) : { ...node, items: items() }, value);
	}

	const entries = () => ownEntries(value as object).map(([key, item]) => {
		const reading = resolve?.(prefix, key);
		const segment: Segment = { kind: reading?.kind === 'key' ? 'key' : 'field', text: key };

		return { key, value: readNode(item, childPath(path, segment, reading?.isDeclared), [...prefix, key], resolve, below) };
	});
	const node = { entries: [] as { key: string, value: DocumentNode }[], kind: 'object' as const, path };

	return parsedFrom(isAgain ? lazily(node, 'entries', entries) : { ...node, entries: entries() }, value);
}
