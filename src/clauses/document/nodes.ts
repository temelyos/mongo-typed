import type { FieldPath } from '../path.js';

/** A value of an inserted document, at its path. */
export type DocumentNode =
	| { readonly entries: readonly { readonly key: string, readonly value: DocumentNode }[], readonly kind: 'object', readonly path: FieldPath }
	| { readonly items: readonly DocumentNode[], readonly kind: 'array', readonly path: FieldPath }
	| { readonly kind: 'value', readonly path: FieldPath, readonly value: unknown };

/** A parsed inserted document: a literal with no operators, every value at its path. */
export interface DocumentTree<TSchema = unknown> {
	readonly kind: 'item',
	readonly root: Extract<DocumentNode, { kind: 'object' }>,
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema
}

/** A value a document stores. */
export interface DocumentValue {
	readonly path: FieldPath,
	readonly value: unknown
}
