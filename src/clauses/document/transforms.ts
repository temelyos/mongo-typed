import type { ValueTake } from '../sites.js';
import type { DocumentNode, DocumentTree } from './nodes.js';

import { RootContext } from '../context.js';
import { ClauseError } from '../errors.js';
import { matches, PathMatch } from '../matcher.js';
import { assertRowValue } from '../shared/values.js';
import { mapList, takeValue } from '../shared/walk.js';
import { readNode } from './parse.js';
import { serializeDocumentNode } from './serialize.js';

/**
 * `document` with each matched value replaced: whole where its path matches, otherwise what lies below it. An `_id` a
 * value lands in is held whole to what the parse holds it to, as the DBRef keys it may hold go by their places in it.
 * With `ignoreUndefined` (the tree was read so), a value mapped is read so too (its copy leaves out keys holding
 * `undefined`), and a field mapped to `undefined` is left out, but the row's `_id`, which is refused.
 */
export function mapDocumentTree<TSchema>(document: DocumentTree<TSchema>, match: PathMatch, take: ValueTake, ignoreUndefined = false): DocumentTree<TSchema> {
	const root = mapNode(document.root, match, take, ignoreUndefined, 'root') as DocumentTree['root'];

	if (root === document.root) return document;

	const id = root.entries.find(({ key }) => key === '_id');

	if (id && !document.root.entries.includes(id)) assertRowValue(id.value.path, serializeDocumentNode(id.value), '_id', false);

	return { kind: 'item', root };
}

/** `node` with what `match` matches replaced; `place`, whether it is the document's root, the row's own `_id`, or below. */
function mapNode(node: DocumentNode, match: PathMatch, take: ValueTake, ignoreUndefined: boolean, place: 'below' | 'root' | 'rowId' = 'below'): DocumentNode {
	if (place !== 'root' && matches(match, node.path)) {
		const given = serializeDocumentNode(node);
		const value = takeValue(take, { context: RootContext, op: 'insert', path: node.path, role: 'stored', value: given });

		if (ignoreUndefined && value === undefined && place === 'rowId') throw new ClauseError('TransformRefused', '_id', 'The row\'s _id is mapped to undefined, which this document reads as no _id');

		return Object.is(value, given) ? node : readNode(value, node.path, node.path.segments.map(segment => segment.text));
	}

	if (node.kind === 'object') {
		const entries = mapList(node.entries, (entry) => {
			const value = mapNode(entry.value, match, take, ignoreUndefined, place === 'root' && entry.key === '_id' ? 'rowId' : 'below');

			return value === entry.value ? entry : { key: entry.key, value };
		});
		// Read with `ignoreUndefined`, a field mapped to `undefined` is no field; a list keeps its elements.
		const kept = ignoreUndefined && entries !== node.entries ? entries.filter((entry, index) => entry === node.entries[index] || entry.value.kind !== 'value' || entry.value.value !== undefined) : entries;

		return kept === node.entries ? node : { entries: kept, kind: 'object', path: node.path };
	}

	if (node.kind === 'array') {
		const items = mapList(node.items, item => mapNode(item, match, take, ignoreUndefined));

		return items === node.items ? node : { items, kind: 'array', path: node.path };
	}

	return node;
}
