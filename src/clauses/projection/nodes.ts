import type { ExpressionNode } from '../expression/nodes.js';
import type { ElementMatchNode } from '../filter/nodes.js';
import type { MetaKeyword } from '../operators/projection.js';
import type { FieldPath } from '../path.js';

/** One key of a projection; `key` as given, `path` from the projection's root. */
export type ProjectionEntry =
	| { readonly entries: readonly ProjectionEntry[], readonly key: string, readonly kind: 'nested', readonly path: FieldPath }
	| { readonly expression: ExpressionNode, readonly key: string, readonly kind: 'expression', readonly path: FieldPath }
	| { readonly key: string, readonly keyword: MetaKeyword, readonly kind: 'meta', readonly path: FieldPath }
	| { readonly key: string, readonly kind: 'elemMatch', readonly match: ElementMatchNode, readonly path: FieldPath }
	/** `1`, `0`, `true`, `false` or another number: kept or removed. */
	| { readonly key: string, readonly kind: 'flag', readonly path: FieldPath, readonly value: boolean | number }
	| { readonly key: string, readonly kind: 'slice', readonly path: FieldPath, readonly value: number | readonly [number, number] };

/**
 * A parsed projection: a find's (`grammar: 'find'`, with `$meta`, `$slice`, `$elemMatch` and a trailing `.$`) or an
 * aggregation `$project` stage's (`grammar: 'aggregation'`, where an operator object is an expression).
 */
export interface ProjectionTree {
	readonly entries: readonly ProjectionEntry[],
	readonly grammar: 'aggregation' | 'find',
	readonly kind: 'projection',
	/** Whether it keeps the fields it names (`inclusion`) or removes them (`exclusion`). */
	readonly mode: 'exclusion' | 'inclusion'
}
