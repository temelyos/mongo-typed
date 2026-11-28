import type { ExpressionNode } from '../expression/nodes.js';
import type { FilterTree } from '../filter/nodes.js';
import type { MetaKeyword } from '../operators/projection.js';
import type { FieldPath } from '../path.js';

/** One key of a projection; `key` as given, `path` from the projection's root. */
export type ProjectionEntry =
	| { entries: readonly ProjectionEntry[], key: string, kind: 'nested', path: FieldPath, raw?: object }
	/** `1`, `0`, `true`, `false` or another number: kept or removed. */
	| { expression: ExpressionNode, key: string, kind: 'expression', path: FieldPath }
	| { filter: FilterTree, key: string, kind: 'elemMatch', path: FieldPath, raw?: object }
	| { key: string, keyword: MetaKeyword, kind: 'meta', path: FieldPath, raw?: object }
	| { key: string, kind: 'flag', path: FieldPath, value: boolean | number }
	| { key: string, kind: 'slice', path: FieldPath, raw?: object, value: number | readonly [number, number] };

/**
 * A parsed projection: a find's (`grammar: 'find'`, with `$meta`, `$slice`, `$elemMatch` and a trailing `.$`) or an
 * aggregation `$project` stage's (`grammar: 'aggregation'`, where an operator object is an expression).
 */
export interface ProjectionTree {
	entries: readonly ProjectionEntry[],
	grammar: 'aggregation' | 'find',
	kind: 'projection',
	/** Whether it keeps the fields it names (`inclusion`) or removes them (`exclusion`). */
	mode: 'exclusion' | 'inclusion',
	raw?: object
}
