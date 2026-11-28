import type { DocumentNode, DocumentTree } from './nodes.js';

import { defineField, Plain } from '../shared/objects.js';

export function serializeDocument(document: DocumentTree): Plain {
	return serializeDocumentNode(document.root) as Plain;
}

export function serializeDocumentNode(node: DocumentNode): unknown {
	switch (node.kind) {
		case 'array': return node.raw ?? node.items.map(serializeDocumentNode);
		case 'object': {
			if (node.raw) return node.raw;

			const result: Plain = {};

			for (const { key, value } of node.entries) defineField(result, key, serializeDocumentNode(value));

			return result;
		}
		case 'value': return node.value;
	}
}
