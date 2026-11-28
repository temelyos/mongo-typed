import type { DocumentNode, DocumentTree } from './nodes.js';

import { ClauseError } from '../errors.js';
import { childPath, FieldPath, Segment, SegmentResolver } from '../path.js';
import { bsonType, isPlainObject, ownEntries } from '../shared/objects.js';
import { freezesWhenBuilt, frozenIfBuiltIn } from '../shared/freeze.js';
import { parsedFrom } from '../shared/raw.js';
import { valueKind } from '../shared/values.js';
import { assertDepth, sparseList, Walked } from '../shared/walk.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/**
 * Refuses a key a stored document may not hold, in `value` at `path`: an unsafe one, or a `$`-prefixed one outside a
 * DBRef. A node `value` holds more than once is checked once.
 */
function assertStorable(value: unknown, path: string, checked: WeakSet<object>): void {
	const kind = valueKind(value);

	if (kind === 'leaf' || checked.has(value as object)) return;
	checked.add(value as object);

	if (kind === 'array') {
		const list = value as unknown[];

		for (let index = 0; index < list.length; index++) {
			if (!Object.hasOwn(list, index)) throw sparseList(path, index);
			assertStorable(list[index], path ? `${path}.${index}` : String(index), checked);
		}
		return;
	}

	for (const [key, item] of ownEntries(value as object)) {
		const at = path ? `${path}.${key}` : key;

		if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', at, `A document may not name a field '${key}'`);
		if (key.startsWith('$')) throw new ClauseError('OperatorSegment', at, `The dollar ($) prefixed field '${key}' in '${at}' is not valid for storage`);
		assertStorable(item, at, checked);
	}
}

/** A document's values: what a value node holds, never frozen with the nodes. */
function isDocumentValue(_value: object, parent: object, key: string): boolean {
	return key === 'value' && (parent as { kind?: unknown }).kind === 'value';
}

/** `node` with `key` built by `build` the first time it is read, and frozen then if `node` is. */
function lazily<TNode extends object>(node: TNode, key: keyof TNode & string, build: () => unknown): TNode {
	let built: unknown;
	let isBuilt = false;

	Object.defineProperty(node, key, {
		configurable: true,
		enumerable: true,
		get: () => {
			if (!isBuilt) {
				built = frozenIfBuiltIn(node, build());
				isBuilt = true;
			}
			return built;
		}
	});

	return freezesWhenBuilt(node, key, isDocumentValue);
}

/**
 * `raw` read as a document to insert. Refuses anything but a plain object at its root, an `_id` that is a list or a
 * regex, a `__proto__`, `constructor` or `prototype` key, a `$`-prefixed key outside a DBRef, and nesting past 180
 * levels. Every key is one segment, dots and all; `resolve` reads a key as a schema names it (a field or a record key).
 */
export function parseDocumentTree(raw: unknown, options: { resolve?: SegmentResolver } = {}): { tree: DocumentTree, walked: Walked } {
	if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', '', `A document must be an object, got ${bsonType(raw)}`);

	const walked = assertDepth(raw, '', 'document');

	const id = raw['_id'];

	if (Array.isArray(id)) throw new ClauseError('InvalidClause', '_id', 'The \'_id\' value cannot be of type array');
	if (id instanceof RegExp) throw new ClauseError('InvalidClause', '_id', 'The \'_id\' value cannot be of type regex');

	const root: FieldPath = options.resolve ? { field: '', isDeclared: true, raw: '', segments: [] } : { field: '', raw: '', segments: [] };

	return { tree: { kind: 'item', root: readNode(raw, root, [], options.resolve) as DocumentTree['root'] }, walked };
}

/**
 * `value` read at `path` as a document's node; `prefix` is the path's segments as a schema reads them. Its keys are
 * checked whole and at once, each node once. A node the value holds again, as server code may share one, has its
 * children read only when first asked for, so a list shared down many levels costs only what is read of it.
 */
export function readNode(value: unknown, path: FieldPath, prefix: readonly string[], resolve?: SegmentResolver, read?: WeakSet<object>): DocumentNode {
	if (!read) assertStorable(value, path.raw, new WeakSet());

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
