import type { ExpressionNode } from '../expression/nodes.js';
import type { ProjectionEntry } from '../projection/nodes.js';
import type { StageField, UpdateTree } from './nodes.js';

import { UPDATE_OPERATORS } from '../operators/update.js';
import { FieldPath } from '../path.js';

/** A value a write stores, and where it comes from. */
export interface StoredValue {
	/** The path a `$rename` moves the value from. */
	from?: FieldPath,
	/**
	 * `given`: the value as written (`$set`, an element `$push` adds, a pipeline's constant); `computed`: from the
	 * operand and what was there (`$inc`, `$currentDate`); `moved`: by `$rename`; `expression`: a pipeline's expression.
	 */
	kind: 'computed' | 'expression' | 'given' | 'moved',
	/** The operator, or the pipeline stage, that stores it. */
	op: string,
	/** Where it is stored; `''` for the whole row. */
	path: FieldPath,
	/** The value given; the expression for `expression`; the operand for `computed`; nothing for `moved`. */
	value?: unknown
}

/** A path an update writes. */
export interface UpdateWrite {
	/** `stores` a value there, `removes` what is there, or moves one away (`renameFrom`) or there (`renameTo`). */
	kind: 'removes' | 'renameFrom' | 'renameTo' | 'stores',
	/** The operator, or the pipeline stage. */
	op: string,
	/** `''` for a stage that writes the whole row. */
	path: FieldPath
}

export const RowPath: FieldPath = { field: '', raw: '', segments: [] };

function projectionLeaves(entries: readonly ProjectionEntry[]): ProjectionEntry[] {
	return entries.flatMap(entry => (entry.kind === 'nested' ? projectionLeaves(entry.entries) : [entry]));
}

function stageFields(fields: readonly StageField[]): Extract<StageField, { kind: 'value' }>[] {
	return fields.flatMap(field => (field.kind === 'nested' ? stageFields(field.entries) : [field]));
}

function storedExpression(op: string, path: FieldPath, expression: ExpressionNode): StoredValue {
	if (expression.kind === 'value') return { kind: 'given', op, path, value: expression.value };
	if (expression.kind === 'operator' && expression.op === '$literal') return { kind: 'given', op, path, value: expression.value };

	return { kind: 'expression', op, path, value: expression };
}

/**
 * What `update` stores, path by path, and where each value comes from: every operator's, each element `$push` and
 * `$addToSet` add, `$rename`'s target, and each field a pipeline stage computes. Operators that only remove store
 * nothing.
 */
export function storedValues(update: UpdateTree): StoredValue[] {
	if (update.form === 'pipeline') {
		return update.stages.flatMap((stage): StoredValue[] => {
			switch (stage.op) {
				case '$addFields':
				case '$set':
					return stageFields(stage.fields).map(field => storedExpression(stage.op, field.path, field.value));
				case '$project':
					return projectionLeaves(stage.projection.entries).flatMap(entry => (entry.kind === 'expression' ? [storedExpression('$project', entry.path, entry.expression)] : []));
				case '$replaceRoot': return [storedExpression('$replaceRoot', RowPath, stage.newRoot)];
				case '$replaceWith': return [storedExpression('$replaceWith', RowPath, stage.value)];
				case '$unset': return [];
			}
		});
	}

	return update.clauses.flatMap(({ entries, op }) => entries.flatMap((entry): StoredValue[] => {
		switch (entry.op) {
			case '$addToSet':
			case '$push':
				return (entry.form === 'each' ? entry.each : [entry.value]).map(value => ({ kind: 'given', op, path: entry.path, value }));
			case '$pull':
			case '$pullAll':
				return [];
			case '$rename': return [{ from: entry.path, kind: 'moved', op, path: entry.to }];
			default: {
				const stores = UPDATE_OPERATORS[entry.op].stores;

				if (stores === 'nothing') return [];

				return [{ kind: stores === 'computed' ? 'computed' : 'given', op, path: entry.path, value: entry.value }];
			}
		}
	}));
}

/** Every path `update` writes, in order: each operator's path, a `$rename`'s target after its source, and each path a pipeline stage writes. */
export function writes(update: UpdateTree): UpdateWrite[] {
	if (update.form === 'pipeline') {
		return update.stages.flatMap((stage): UpdateWrite[] => {
			switch (stage.op) {
				case '$addFields':
				case '$set':
					return stageFields(stage.fields).map(field => ({ kind: 'stores', op: stage.op, path: field.path }));
				case '$project':
					return stage.projection.mode === 'inclusion'
						? [{ kind: 'stores', op: '$project', path: RowPath }]
						: projectionLeaves(stage.projection.entries).map(entry => ({ kind: 'removes', op: '$project', path: entry.path }));
				case '$replaceRoot':
				case '$replaceWith':
					return [{ kind: 'stores', op: stage.op, path: RowPath }];
				case '$unset': return stage.paths.map(path => ({ kind: 'removes', op: '$unset', path }));
			}
		});
	}

	return update.clauses.flatMap(({ entries, op }) => entries.flatMap((entry): UpdateWrite[] => {
		if (entry.op === '$rename') return [{ kind: 'renameFrom', op, path: entry.path }, { kind: 'renameTo', op, path: entry.to }];

		return [{ kind: UPDATE_OPERATORS[entry.op].stores === 'nothing' ? 'removes' : 'stores', op, path: entry.path }];
	}));
}
