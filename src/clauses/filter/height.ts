import type { ConditionNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { serializeExpression } from '../expression/serialize.js';
import { unknownNode } from '../shared/brand.js';
import { sourceOf } from '../shared/raw.js';
import { rawHeight } from '../shared/walk.js';

/** Each filter's height, as {@link filterHeight} measures it: a tree never changes, so it is measured once. */
const heights = new WeakMap<FilterTree, number>();

function clauseHeight(clause: FilterClause): number {
	switch (clause.kind) {
		case 'deferred':
		case 'operator':
			return rawHeight(clause.value);
		case 'expr': return rawHeight(serializeExpression(clause.expression));
		case 'field': return conditionHeight(clause.condition);
		case 'logical': return sourceOf(clause) === undefined ? listHeight(clause.arms, filterHeight) : rawHeight(sourceOf(clause));
		default: return unknownNode(clause);
	}
}

function conditionHeight(condition: ConditionNode): number {
	if (condition.kind === 'equals') return rawHeight(condition.value);
	if (sourceOf(condition) !== undefined) return rawHeight(sourceOf(condition));

	let height = 1;

	for (const node of condition.ops) height = Math.max(height, 1 + operandHeight(node));

	return height;
}

function elementMatchHeight(match: ElementMatchNode): number {
	return match.kind === 'filter' ? filterHeight(match.filter) : conditionHeight(match.condition);
}

/**
 * How many objects and lists deep `filter` nests as `serializeFilter` writes it, read from the tree: a node untouched
 * since its parse by its source (whose height the parse kept, or which is measured once), any other from its parts.
 * Nothing is written out but an `$expr` a transform rebuilt, and only where it is first measured.
 */
export function filterHeight(filter: FilterTree): number {
	const known = heights.get(filter);

	if (known !== undefined) return known;

	const source = sourceOf(filter);
	let height = 1;

	if (source !== undefined) {
		height = rawHeight(source);
	} else {
		for (const clause of filter.clauses) height = Math.max(height, 1 + clauseHeight(clause));
	}
	heights.set(filter, height);

	return height;
}

/** A list's height: one level, and its deepest item's. */
function listHeight<TItem>(items: readonly TItem[], height: (item: TItem) => number): number {
	let deepest = 0;

	for (const item of items) deepest = Math.max(deepest, height(item));

	return 1 + deepest;
}

function operandHeight(node: FilterOperatorNode): number {
	switch (node.op) {
		case '$all': {
			if (sourceOf(node) !== undefined) return rawHeight(sourceOf(node));

			// An item of matches is `{ $elemMatch: … }`: a level above its match.
			return listHeight(node.items, item => (item.kind === 'value' ? rawHeight(item.value) : sourceOf(item) === undefined ? 1 + elementMatchHeight(item.match) : rawHeight(sourceOf(item))));
		}
		case '$elemMatch': return elementMatchHeight(node.match);
		case '$in':
		case '$nin':
			return rawHeight(sourceOf(node) ?? node.values);
		case '$not': return conditionHeight(node.condition);
		default: return rawHeight(node.value);
	}
}
