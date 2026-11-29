import type { ConditionNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { serializeExpression } from '../expression/serialize.js';
import { unknownNode } from '../shared/brand.js';
import { defineField, Plain } from '../shared/objects.js';
import { sourceOf } from '../shared/raw.js';

export function clauseKey(clause: FilterClause): string {
	switch (clause.kind) {
		case 'deferred':
		case 'field':
			return clause.path.raw;
		case 'expr': return '$expr';
		default: return clause.op;
	}
}

export function serializeClause(clause: FilterClause): unknown {
	switch (clause.kind) {
		case 'deferred': return clause.value;
		case 'expr': return serializeExpression(clause.expression);
		case 'field': return serializeCondition(clause.condition);
		case 'logical': return sourceOf(clause) ?? clause.arms.map(serializeFilter);
		case 'operator': return clause.value;
		default: return unknownNode(clause);
	}
}

export function serializeCondition(condition: ConditionNode): unknown {
	if (condition.kind === 'equals') return condition.value;
	if (sourceOf(condition)) return sourceOf(condition);

	const operators: Plain = {};

	for (const node of condition.ops) operators[node.op] = serializeOperand(node);

	return operators;
}

export function serializeElementMatch(match: ElementMatchNode): unknown {
	return match.kind === 'filter' ? serializeFilter(match.filter) : serializeCondition(match.condition);
}

export function serializeFilter(filter: FilterTree): Plain {
	if (sourceOf(filter)) return sourceOf(filter) as Plain;

	const result: Plain = {};

	for (const clause of filter.clauses) defineField(result, clauseKey(clause), serializeClause(clause));

	return result;
}

function serializeOperand(node: FilterOperatorNode): unknown {
	switch (node.op) {
		case '$all': return sourceOf(node) ?? node.items.map(item => (item.kind === 'value' ? item.value : sourceOf(item) ?? { $elemMatch: serializeElementMatch(item.match) }));
		case '$elemMatch': return serializeElementMatch(node.match);
		case '$in':
		case '$nin':
			return sourceOf(node) ?? node.values;
		case '$not': return serializeCondition(node.condition);
		default: return node.value;
	}
}
