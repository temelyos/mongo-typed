import type { ExpressionNode } from '../expression/nodes.js';
import type { ProjectionEntry } from '../projection/nodes.js';
import type { StageField, StageNode } from './nodes.js';

import { constantOf } from '../expression/constant.js';
import { childPath, FieldPath } from '../path.js';
import { Digits } from '../shared/segments.js';
import { valueDepth } from '../shared/walk.js';

/** A constant a pipeline stage stores, at its path. */
export interface StageConstant {
	node: ExpressionNode,
	path: FieldPath,
	value: unknown
}

export const RowPath: FieldPath = { field: '', raw: '', segments: [] };

/** The paths below `path` an expression stores constants at: itself when constant, a document's entries, `$mergeObjects`' documents. */
export function expressionConstants(node: ExpressionNode, path: FieldPath): StageConstant[] {
	const constant = constantOf(node);

	if (constant && path.raw !== '') return [{ node, path, value: constant.value }];
	if (node.kind === 'document') return node.entries.flatMap(({ key, value }) => expressionConstants(value, keyPath(path, key)));
	if (node.kind === 'operator' && node.op === '$mergeObjects') return node.args.flatMap(arg => expressionConstants(arg, path));

	return [];
}

/**
 * How many levels the value `node` computes nests, as far as its constants say: a constant's own, a document's or
 * list's built of them, the deepest of the documents `$mergeObjects` merges; 0 for what only running it tells.
 */
export function expressionDepth(node: ExpressionNode): number {
	const constant = constantOf(node);

	if (constant) return valueDepth(constant.value);
	if (node.kind === 'document') return 1 + Math.max(0, ...node.entries.map(({ value }) => expressionDepth(value)));
	if (node.kind === 'array') return 1 + Math.max(0, ...node.items.map(expressionDepth));
	if (node.kind === 'operator' && node.op === '$mergeObjects') return Math.max(0, ...node.args.map(expressionDepth));

	return 0;
}

export function keyPath(path: FieldPath, key: string): FieldPath {
	return childPath(path, Digits.test(key) ? { kind: 'key', text: key } : { kind: 'field', text: key });
}

export function projectionLeaves(entries: readonly ProjectionEntry[]): ProjectionEntry[] {
	return entries.flatMap(entry => (entry.kind === 'nested' ? projectionLeaves(entry.entries) : [entry]));
}

/**
 * Every constant `stage` stores, at the path it lands at: each field `$set`/`$addFields` or `$project` sets to a
 * constant (a value, `$literal`'s, a list of constants), and in what `$replaceWith`/`$replaceRoot` leave, each
 * constant of a document, at any depth, and of a document `$mergeObjects` merges in.
 */
export function stageConstants(stage: StageNode): StageConstant[] {
	switch (stage.op) {
		case '$addFields':
		case '$set':
			return stageFieldLeaves(stage.fields).flatMap(field => expressionConstants(field.value, field.path));
		case '$project':
			return projectionLeaves(stage.projection.entries).flatMap(entry => (entry.kind === 'expression' ? expressionConstants(entry.expression, entry.path) : []));
		case '$replaceRoot': return expressionConstants(stage.newRoot, RowPath);
		case '$replaceWith': return expressionConstants(stage.value, RowPath);
		case '$unset': return [];
	}
}

export function stageFieldLeaves(fields: readonly StageField[]): Extract<StageField, { kind: 'value' }>[] {
	return fields.flatMap(field => (field.kind === 'nested' ? stageFieldLeaves(field.entries) : [field]));
}
