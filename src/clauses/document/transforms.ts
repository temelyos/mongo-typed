import type { ValueTake } from '../sites.js';
import type { DocumentNode, DocumentTree } from './nodes.js';

import { RootContext } from '../context.js';
import { matches, PathMatch } from '../matcher.js';
import { assertRowValue } from '../shared/values.js';
import { mapList, takeValue } from '../shared/walk.js';
import { readNode } from './parse.js';
import { serializeDocumentNode } from './serialize.js';

/**
 * `document` with each matched value replaced: whole where its path matches, otherwise what lies below it. An `_id` a
 * value lands in is held whole to what the parse holds it to, as the DBRef keys it may hold go by their places in it.
 */
export function mapDocumentTree<TSchema>(document: DocumentTree<TSchema>, match: PathMatch, take: ValueTake): DocumentTree<TSchema> {
	const root = mapNode(document.root, match, take) as DocumentTree['root'];

	if (root === document.root) return document;

	const id = root.entries.find(({ key }) => key === '_id');

	if (id && !document.root.entries.includes(id)) assertRowValue(id.value.path, serializeDocumentNode(id.value), '_id', false);

	return { kind: 'item', root };
}

function mapNode(node: DocumentNode, match: PathMatch, take: ValueTake): DocumentNode {
	if (node.path.raw !== '' && matches(match, node.path)) {
		const given = serializeDocumentNode(node);
		const value = takeValue(take, { context: RootContext, op: 'insert', path: node.path, role: 'stored', value: given });

		return Object.is(value, given) ? node : readNode(value, node.path, node.path.segments.map(segment => segment.text));
	}

	if (node.kind === 'object') {
		const entries = mapList(node.entries, (entry) => {
			const value = mapNode(entry.value, match, take);

			return value === entry.value ? entry : { key: entry.key, value };
		});

		return entries === node.entries ? node : { entries, kind: 'object', path: node.path };
	}

	if (node.kind === 'array') {
		const items = mapList(node.items, item => mapNode(item, match, take));

		return items === node.items ? node : { items, kind: 'array', path: node.path };
	}

	return node;
}
