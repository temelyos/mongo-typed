import type { FieldPath } from '../path.js';

/** A value of an inserted document, at its path. */
export type DocumentNode =
	| { entries: readonly { key: string, value: DocumentNode }[], kind: 'object', path: FieldPath, raw?: object }
	| { items: readonly DocumentNode[], kind: 'array', path: FieldPath, raw?: readonly unknown[] }
	| { kind: 'value', path: FieldPath, value: unknown };

/** A parsed inserted document: a literal with no operators, every value at its path. */
export interface DocumentTree<TSchema = unknown> {
	kind: 'item',
	root: Extract<DocumentNode, { kind: 'object' }>,
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema
}

/** A value a document stores. */
export interface DocumentValue {
	path: FieldPath,
	value: unknown
}
