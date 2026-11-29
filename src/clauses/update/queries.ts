import type { ExpressionNode } from '../expression/nodes.js';
import type { ExpressionReads } from '../expression/reads.js';
import type { UpdateTree } from './nodes.js';

import { constantOf } from '../expression/constant.js';
import { readsOf } from '../expression/reads.js';
import { PathMatch } from '../matcher.js';
import { UPDATE_OPERATORS } from '../operators/update.js';
import { FieldPath } from '../path.js';
import { assertTree } from '../shared/brand.js';
import { valuesAt } from '../values-at.js';
import { projectionLeaves, RowPath, stageConstants, stageFieldLeaves } from './constants.js';

/** A value a pipeline stage computes by an expression. */
export interface StoredExpression {
	from?: undefined,
	kind: 'expression',
	/** The pipeline stage that stores it. */
	op: string,
	/** Where it is stored; an empty path for the whole row, which only a `covers` or `overlaps` matcher matches. */
	path: FieldPath,
	/**
	 * What it reads of the row, as `reads` would tell of it, read from the root. `value` is a node of the tree, no root,
	 * so `reads` refuses it: this is how to judge what each written path reads.
	 */
	reads: ExpressionReads,
	storedAt?: undefined,
	/** The expression. */
	value: ExpressionNode
}

/** A value an operator or a stage stores as written (`given`), or computes from its operand and what was there (`computed`). */
export interface StoredGiven {
	from?: undefined,
	kind: 'computed' | 'given',
	/** The operator, or the pipeline stage, that stores it. */
	op: string,
	/** Where it is stored. */
	path: FieldPath,
	reads?: undefined,
	/** For a value found inside one stored whole (`expand`), the path that whole value is stored at. */
	storedAt?: FieldPath,
	/** The value given; the operand for `computed`. */
	value: unknown
}

/** A value `$rename` moves. */
export interface StoredMove {
	/** The path it moves the value from. */
	from: FieldPath,
	kind: 'moved',
	op: string,
	/** The path it moves the value to. */
	path: FieldPath,
	reads?: undefined,
	storedAt?: undefined,
	value?: undefined
}

/**
 * A value a write stores, and where it comes from, by `kind`: `given`, the value as written (`$set`, an element `$push`
 * adds, a pipeline's constant); `computed`, from the operand and what was there (`$inc`, `$currentDate`); `expression`,
 * a pipeline's expression, with what it reads; `moved`, by `$rename`. A field one kind lacks is `undefined` on it, so
 * reading it needs no narrowing, as 2.0.0's single interface allowed.
 */
export type StoredValue = StoredExpression | StoredGiven | StoredMove;

/** A path an update writes. */
export interface UpdateWrite {
	/** `stores` a value there, `removes` what is there, or moves one away (`renameFrom`) or there (`renameTo`). */
	kind: 'removes' | 'renameFrom' | 'renameTo' | 'stores',
	/** The operator, or the pipeline stage. */
	op: string,
	/** An empty path for a stage that writes the whole row, which only a `covers` or `overlaps` matcher matches. */
	path: FieldPath
}

function operatorValues(update: Extract<UpdateTree, { form: 'operators' }>): StoredValue[] {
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

function pipelineValues(update: Extract<UpdateTree, { form: 'pipeline' }>): StoredValue[] {
	return update.stages.flatMap((stage): StoredValue[] => {
		const stored = (path: FieldPath, value: ExpressionNode): StoredValue => {
			const constant = constantOf(value);

			return constant ? { kind: 'given', op: stage.op, path, value: constant.value } : computed(path, value);
		};
		const computed = (path: FieldPath, value: ExpressionNode): StoredValue => ({ kind: 'expression', op: stage.op, path, reads: readsOf(value), value });
		const constants = stageConstants(stage).map(({ path, value }): StoredValue => ({ kind: 'given', op: stage.op, path, value }));

		switch (stage.op) {
			case '$addFields':
			case '$set':
				return stageFieldLeaves(stage.fields).map(field => stored(field.path, field.value));
			case '$project':
				return projectionLeaves(stage.projection.entries).flatMap(entry => (entry.kind === 'expression' ? [stored(entry.path, entry.expression)] : []));
			case '$replaceRoot': return [computed(RowPath, stage.newRoot), ...constants];
			case '$replaceWith': return [computed(RowPath, stage.value), ...constants];
			case '$unset': return [];
		}
	});
}

/**
 * What `update` stores, path by path, and where each value comes from: every operator's, each element `$push` and
 * `$addToSet` add, `$rename`'s target, each expression a pipeline stage computes, and each constant it stores, those
 * inside a document `$replaceWith` leaves included. Operators that only remove store nothing. With `expand`, a value
 * stored whole also gives the values inside it at the paths `expand` matches, so a `$set` of `token` is reported at
 * `token.ciphertext`. A whole-row stage stores at an empty path, which only a `covers` or `overlaps` matcher matches.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function storedValues(update: UpdateTree, options: { expand?: PathMatch } = {}): StoredValue[] {
	assertTree('storedValues', update, 'update');

	return storedValuesOf(update, options);
}

/** {@link storedValues} of an update still being parsed, before it carries the brand. */
export function storedValuesOf(update: UpdateTree, options: { expand?: PathMatch } = {}): StoredValue[] {
	const found = update.form === 'pipeline' ? pipelineValues(update) : operatorValues(update);

	if (!options.expand) return found;

	return found.flatMap((stored) => {
		if (stored.kind !== 'given' && stored.kind !== 'computed') return [stored];

		const inside = valuesAt(stored.value, stored.path, options.expand!).filter(({ path }) => path !== stored.path);

		return [stored, ...inside.map(({ path, value }): StoredValue => ({ kind: stored.kind, op: stored.op, path, storedAt: stored.path, value }))];
	});
}

/**
 * Every path `update` writes, in order: each operator's path, a `$rename`'s target after its source, and each path a
 * pipeline stage writes. A stage writing the whole row (`$replaceWith`, `$replaceRoot`, an inclusion `$project`) writes
 * an empty path, which only a `covers` or `overlaps` matcher matches.
 */
export function writes(update: UpdateTree): UpdateWrite[] {
	assertTree('writes', update, 'update');

	if (update.form === 'pipeline') {
		return update.stages.flatMap((stage): UpdateWrite[] => {
			switch (stage.op) {
				case '$addFields':
				case '$set':
					return stageFieldLeaves(stage.fields).map(field => ({ kind: 'stores', op: stage.op, path: field.path }));
				case '$project':
					return stage.projection.mode === 'inclusion'
						? [{ kind: 'stores', op: '$project', path: RowPath }]
						// An exclusion removes its fields, but never _id, which an update always keeps; a $meta beside it stores one.
						: projectionLeaves(stage.projection.entries).filter(entry => entry.path.raw !== '_id').map(entry => ({ kind: entry.kind === 'expression' ? 'stores' : 'removes', op: '$project', path: entry.path }));
				case '$replaceRoot':
				case '$replaceWith':
					return [{ kind: 'stores', op: stage.op, path: RowPath }];
				// An update keeps _id, however a stage names it.
				case '$unset': return stage.paths.filter(path => path.raw !== '_id').map(path => ({ kind: 'removes', op: '$unset', path }));
			}
		});
	}

	return update.clauses.flatMap(({ entries, op }) => entries.flatMap((entry): UpdateWrite[] => {
		if (entry.op === '$rename') return [{ kind: 'renameFrom', op, path: entry.path }, { kind: 'renameTo', op, path: entry.to }];

		return [{ kind: UPDATE_OPERATORS[entry.op].stores === 'nothing' ? 'removes' : 'stores', op, path: entry.path }];
	}));
}
