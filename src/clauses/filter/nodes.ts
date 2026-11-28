import type { ExpressionNode } from '../expression/nodes.js';
import type { FieldOperator } from '../operators/filter.js';
import type { FieldPath } from '../path.js';

/** An item of `$all`: a value an element must equal, or an `$elemMatch` an element must match. */
export type AllItemNode =
	| { readonly kind: 'elemMatch', readonly match: ElementMatchNode }
	| { readonly kind: 'value', readonly value: unknown };

/** What a field is compared with: a value (an object or array compared whole, a regex as a pattern), or operators. */
export type ConditionNode =
	| { readonly kind: 'equals', readonly value: unknown }
	| { readonly kind: 'operators', readonly ops: readonly FilterOperatorNode[] };

/** A field clause left for a later parse: see `FilterParseOptions.defer`. */
export type DeferredNode = Extract<FilterClause, { kind: 'deferred' }>;

/** What `$elemMatch` and `$pull` match an element by: a filter on its fields, or a condition on the element itself. */
export type ElementMatchNode =
	| { readonly condition: ConditionNode, readonly kind: 'condition' }
	| { readonly filter: FilterTree, readonly kind: 'filter' };

/** One key of a filter. */
export type FilterClause =
	| { readonly arms: readonly FilterTree[], readonly kind: 'logical', readonly op: '$and' | '$nor' | '$or' }
	| { readonly condition: ConditionNode, readonly kind: 'field', readonly path: FieldPath }
	/**
	 * A field clause the parse was told to leave for a later one (`FilterParseOptions.defer`): its path, below `prefix`,
	 * checked as a key alone, read without a schema; its value as given, unread.
	 */
	| { readonly expression: ExpressionNode, readonly kind: 'expr' }
	| { readonly kind: 'deferred', readonly path: FieldPath, readonly prefix: FieldPath, readonly value: unknown }
	/** `$comment`, `$jsonSchema`, `$sampleRate`, `$text`, `$where`: kept as given. */
	| { readonly kind: 'operator', readonly op: '$comment' | '$jsonSchema' | '$sampleRate' | '$text' | '$where', readonly value: unknown };

/** One operator of a field's condition, in the order given. */
export type FilterOperatorNode =
	| { readonly condition: ConditionNode, readonly op: '$not' }
	| { readonly items: readonly AllItemNode[], readonly op: '$all' }
	| { readonly match: ElementMatchNode, readonly op: '$elemMatch' }
	| { readonly op: '$eq' | '$gt' | '$gte' | '$lt' | '$lte' | '$ne', readonly value: unknown }
	| { readonly op: '$in' | '$nin', readonly values: readonly unknown[] }
	| { readonly op: Exclude<FieldOperator, '$all' | '$elemMatch' | '$eq' | '$gt' | '$gte' | '$in' | '$lt' | '$lte' | '$ne' | '$nin' | '$not'>, readonly value: unknown };

/**
 * A parsed filter: its clauses, one per key, in order; the object itself is an implicit `$and`. `TSchema` is the
 * schema the filter was written for, kept for {@link serialize}'s return type.
 */
export interface FilterTree<TSchema = unknown> {
	readonly clauses: readonly FilterClause[],
	readonly kind: 'filter',
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema
}
