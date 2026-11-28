import type { DocumentNode, DocumentTree } from './nodes.js';

import { ClauseError } from '../errors.js';
import { childPath, FieldPath, Segment, SegmentResolver } from '../path.js';
import { bsonText, isPlainObject, ownEntries } from '../shared/objects.js';
import { isDbRef, valueKind } from '../shared/values.js';
import { assertDepth } from '../shared/walk.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/**
 * `raw` read as a document to insert. Refuses anything but a plain object at its root, an `_id` that is a list or a
 * regex, a `__proto__`, `constructor` or `prototype` key, a `$`-prefixed key outside a DBRef, and nesting past 180
 * levels. Every key is one segment, dots and all; `resolve` reads a key as a schema names it (a field or a record key).
 */
export function parseDocumentTree(raw: unknown, options: { resolve?: SegmentResolver } = {}): DocumentTree {
	if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', '', `A document must be an object, got ${bsonText(raw)}`);

	assertDepth(raw, '', 'document');

	const id = raw['_id'];

	if (Array.isArray(id)) throw new ClauseError('InvalidClause', '_id', 'The \'_id\' value cannot be of type array');
	if (id instanceof RegExp) throw new ClauseError('InvalidClause', '_id', 'The \'_id\' value cannot be of type regex');

	return { kind: 'item', root: readNode(raw, { field: '', raw: '', segments: [] }, [], options.resolve) as DocumentTree['root'] };
}

/** `value` read at `path` as a document's node; `prefix` is the path's segments as a schema reads them. */
export function readNode(value: unknown, path: FieldPath, prefix: readonly string[], resolve?: SegmentResolver): DocumentNode {
	switch (valueKind(value)) {
		case 'array': return {
			items: (value as unknown[]).map((item, index) => readNode(item, childPath(path, { index, kind: 'index', text: String(index) }), [...prefix, String(index)], resolve)),
			kind: 'array',
			path,
			raw: value as unknown[]
		};
		case 'leaf':
			// A DBRef is a value of its own, but its fields beside $ref, $id and $db are still fields.
			if (isPlainObject(value) && isDbRef(value)) {
				for (const key of Object.keys(value)) {
					if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', path.raw, `A document may not name a field '${key}'`);
				}
			}

			return { kind: 'value', path, value };
		case 'object': return {
			entries: ownEntries(value as object).map(([key, item]) => {
				const at = path.raw ? `${path.raw}.${key}` : key;

				if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', at, `A document may not name a field '${key}'`);
				if (key.startsWith('$')) throw new ClauseError('OperatorSegment', at, `The dollar ($) prefixed field '${key}' in '${at}' is not valid for storage`);

				const reading = resolve?.(prefix, key);
				const segment: Segment = { kind: reading?.kind === 'key' ? 'key' : 'field', text: key };

				return { key, value: readNode(item, childPath(path, segment), [...prefix, key], resolve) };
			}),
			kind: 'object',
			path,
			raw: value as object
		};
	}
}
