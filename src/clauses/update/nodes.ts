import type { ExpressionNode } from '../expression/nodes.js';
import type { ElementMatchNode, FilterTree } from '../filter/nodes.js';
import type { UpdateOperatorName } from '../operators/update.js';
import type { FieldPath } from '../path.js';
import type { ProjectionTree } from '../projection/nodes.js';

/** One entry of an update's `arrayFilters`: a filter, or a `null` or `undefined` one mongod passes over, kept so the list writes back as given. */
export type ArrayFilterEntry = ArrayFilterNode | SkippedArrayFilterNode;

/** An array filter: the identifier its paths start with, and the filter on the elements `$[identifier]` reaches. */
export interface ArrayFilterNode {
	readonly filter: FilterTree,
	readonly identifier: string
}

/** An update given as operators: its clauses, one per operator, in order, and its array filters, as given. */
export interface OperatorUpdateTree<TSchema = unknown> {
	readonly arrayFilters: readonly ArrayFilterEntry[],
	readonly clauses: readonly UpdateClause[],
	readonly form: 'operators',
	readonly kind: 'update',
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema
}

/** An update given as a pipeline of stages. */
export interface PipelineUpdateTree<TSchema = unknown> {
	readonly form: 'pipeline',
	readonly kind: 'update',
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema,
	readonly stages: readonly StageNode[]
}

/** A `null` or `undefined` array filter: it defines no identifier, and queries and transforms pass it over. */
export interface SkippedArrayFilterNode {
	readonly kind: 'skipped',
	readonly value: null | undefined
}

/** A field an `$addFields` or `$set` stage writes: an expression, or an object of fields below it. */
export type StageField =
	| { readonly entries: readonly StageField[], readonly key: string, readonly kind: 'nested', readonly path: FieldPath }
	| { readonly key: string, readonly kind: 'value', readonly path: FieldPath, readonly value: ExpressionNode };

/** A stage of an update pipeline. */
export type StageNode =
	| { readonly fields: readonly StageField[], readonly op: '$addFields' | '$set' }
	| { readonly newRoot: ExpressionNode, readonly op: '$replaceRoot' }
	| { readonly op: '$project', readonly projection: ProjectionTree }
	| { readonly op: '$replaceWith', readonly value: ExpressionNode }
	| { readonly op: '$unset', readonly paths: readonly FieldPath[], readonly spec: readonly string[] | string };

/** One operator's clause: its entries, one per path, in order. */
export interface UpdateClause {
	readonly entries: readonly UpdateEntry[],
	readonly op: UpdateOperatorName
}

/** One path an update operator names, with what it takes there. */
export type UpdateEntry =
	| { readonly each: readonly unknown[], readonly form: 'each', readonly modifiers: readonly { readonly key: string, readonly value: unknown }[], readonly op: '$addToSet' | '$push', readonly path: FieldPath }
	| { readonly form: 'one', readonly op: '$addToSet' | '$push', readonly path: FieldPath, readonly value: unknown }
	| { readonly match: ElementMatchNode, readonly op: '$pull', readonly path: FieldPath }
	| { readonly op: '$bit' | '$currentDate' | '$inc' | '$max' | '$min' | '$mul' | '$pop' | '$set' | '$setOnInsert' | '$unset', readonly path: FieldPath, readonly value: unknown }
	| { readonly op: '$pullAll', readonly path: FieldPath, readonly values: readonly unknown[] }
	| { readonly op: '$rename', readonly path: FieldPath, readonly to: FieldPath };

/** A parsed update: operators or a pipeline. */
export type UpdateTree<TSchema = unknown> = OperatorUpdateTree<TSchema> | PipelineUpdateTree<TSchema>;
