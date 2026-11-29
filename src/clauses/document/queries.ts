import type { DocumentNode, DocumentTree, DocumentValue } from './nodes.js';

import { assertTree } from '../shared/brand.js';
import { serializeDocumentNode } from './serialize.js';

/**
 * Every value `document` stores, at every path, outermost first: each object and list as well as what it holds.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported (`cloneClause` from `mongo-typed/testing` copies one).
 */
export function documentValues(document: DocumentTree): DocumentValue[] {
	assertTree('documentValues', document, 'document');

	const found: DocumentValue[] = [];
	const visit = (node: DocumentNode): void => {
		found.push({ path: node.path, value: serializeDocumentNode(node) });

		if (node.kind === 'object') for (const { value } of node.entries) visit(value);
		if (node.kind === 'array') for (const item of node.items) visit(item);
	};

	for (const { value } of document.root.entries) visit(value);

	return found;
}
