import type { DocumentNode, DocumentTree } from './nodes.js';

import { unknownNode } from '../shared/brand.js';
import { defineField, Plain } from '../shared/objects.js';
import { sourceOf } from '../shared/raw.js';

export function serializeDocument(document: DocumentTree): Plain {
	return serializeDocumentNode(document.root) as Plain;
}

export function serializeDocumentNode(node: DocumentNode): unknown {
	switch (node.kind) {
		case 'array': return sourceOf(node) ?? node.items.map(serializeDocumentNode);
		case 'object': {
			if (sourceOf(node)) return sourceOf(node);

			const result: Plain = {};

			for (const { key, value } of node.entries) defineField(result, key, serializeDocumentNode(value));

			return result;
		}
		case 'value': return node.value;
		default: return unknownNode(node);
	}
}
