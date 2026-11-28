import type { ExpressionNode } from '../expression/nodes.js';
import type { ElementMatchNode, FilterTree } from '../filter/nodes.js';
import type { UpdateOperatorName } from '../operators/update.js';
import type { FieldPath } from '../path.js';
import type { ProjectionTree } from '../projection/nodes.js';

/** One entry of an update's `arrayFilters`: a filter, or a `null` or `undefined` one mongod passes over, kept so the list writes back as given. */
export type ArrayFilterEntry = ArrayFilterNode | SkippedArrayFilterNode;

/** An array filter: the identifier its paths start with, and the filter on the elements `$[identifier]` reaches. */
export interface ArrayFilterNode {
	filter: FilterTree,
	identifier: string,
	raw?: object
}

/** An update given as operators: its clauses, one per operator, in order, and its array filters, as given. */
export interface OperatorUpdateTree<TSchema = unknown> {
	arrayFilters: readonly ArrayFilterEntry[],
	clauses: readonly UpdateClause[],
	form: 'operators',
	kind: 'update',
	raw?: object,
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema
}

/** An update given as a pipeline of stages. */
export interface PipelineUpdateTree<TSchema = unknown> {
	form: 'pipeline',
	kind: 'update',
	raw?: readonly unknown[],
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema,
	stages: readonly StageNode[]
}

/** A `null` or `undefined` array filter: it defines no identifier, and queries and transforms pass it over. */
export interface SkippedArrayFilterNode {
	kind: 'skipped',
	raw: null | undefined
}

/** A field an `$addFields` or `$set` stage writes: an expression, or an object of fields below it. */
export type StageField =
	| { entries: readonly StageField[], key: string, kind: 'nested', path: FieldPath, raw?: object }
	| { key: string, kind: 'value', path: FieldPath, value: ExpressionNode };

/** A stage of an update pipeline. */
export type StageNode =
	| { fields: readonly StageField[], op: '$addFields' | '$set', raw?: object }
	| { newRoot: ExpressionNode, op: '$replaceRoot', raw?: object }
	| { op: '$project', projection: ProjectionTree, raw?: object }
	| { op: '$replaceWith', raw?: object, value: ExpressionNode }
	| { op: '$unset', paths: readonly FieldPath[], raw?: object, spec: readonly string[] | string };

/** One operator's clause: its entries, one per path, in order. */
export interface UpdateClause {
	entries: readonly UpdateEntry[],
	op: UpdateOperatorName,
	raw?: object
}

/** One path an update operator names, with what it takes there. */
export type UpdateEntry =
	| { each: readonly unknown[], form: 'each', modifiers: readonly { key: string, value: unknown }[], op: '$addToSet' | '$push', path: FieldPath, raw?: object }
	| { form: 'one', op: '$addToSet' | '$push', path: FieldPath, value: unknown }
	| { match: ElementMatchNode, op: '$pull', path: FieldPath }
	| { op: '$bit' | '$currentDate' | '$inc' | '$max' | '$min' | '$mul' | '$pop' | '$set' | '$setOnInsert' | '$unset', path: FieldPath, value: unknown }
	| { op: '$pullAll', path: FieldPath, raw?: readonly unknown[], values: readonly unknown[] }
	| { op: '$rename', path: FieldPath, to: FieldPath };

/** A parsed update: operators or a pipeline. */
export type UpdateTree<TSchema = unknown> = OperatorUpdateTree<TSchema> | PipelineUpdateTree<TSchema>;
