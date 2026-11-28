import type { ExpressionNode } from '../expression/nodes.js';
import type { FieldOperator } from '../operators/filter.js';
import type { FieldPath } from '../path.js';

/** An item of `$all`: a value an element must equal, or an `$elemMatch` an element must match. */
export type AllItemNode =
	| { kind: 'elemMatch', match: ElementMatchNode, raw?: object }
	| { kind: 'value', value: unknown };

/** What a field is compared with: a value (an object or array compared whole, a regex as a pattern), or operators. */
export type ConditionNode =
	| { kind: 'equals', value: unknown }
	| { kind: 'operators', ops: readonly FilterOperatorNode[], raw?: object };

/** What `$elemMatch` and `$pull` match an element by: a filter on its fields, or a condition on the element itself. */
export type ElementMatchNode =
	| { condition: ConditionNode, kind: 'condition' }
	| { filter: FilterTree, kind: 'filter' };

/** One key of a filter. */
export type FilterClause =
	| { arms: readonly FilterTree[], kind: 'logical', op: '$and' | '$nor' | '$or', raw?: readonly unknown[] }
	| { condition: ConditionNode, kind: 'field', path: FieldPath }
	| { expression: ExpressionNode, kind: 'expr' }
	/** `$comment`, `$jsonSchema`, `$sampleRate`, `$text`, `$where`: kept as given. */
	| { kind: 'operator', op: '$comment' | '$jsonSchema' | '$sampleRate' | '$text' | '$where', value: unknown };

/** One operator of a field's condition, in the order given. */
export type FilterOperatorNode =
	| { condition: ConditionNode, op: '$not' }
	| { items: readonly AllItemNode[], op: '$all', raw?: readonly unknown[] }
	| { match: ElementMatchNode, op: '$elemMatch' }
	| { op: '$eq' | '$gt' | '$gte' | '$lt' | '$lte' | '$ne', value: unknown }
	| { op: '$in' | '$nin', raw?: readonly unknown[], values: readonly unknown[] }
	| { op: Exclude<FieldOperator, '$all' | '$elemMatch' | '$eq' | '$gt' | '$gte' | '$in' | '$lt' | '$lte' | '$ne' | '$nin' | '$not'>, value: unknown };

/**
 * A parsed filter: its clauses, one per key, in order; the object itself is an implicit `$and`. `TSchema` is the
 * schema the filter was written for, kept for {@link serialize}'s return type.
 */
export interface FilterTree<TSchema = unknown> {
	clauses: readonly FilterClause[],
	kind: 'filter',
	raw?: object,
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema
}
