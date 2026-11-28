import type { ConditionNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { serializeExpression } from '../expression/serialize.js';
import { defineField, Plain } from '../shared/objects.js';

function clauseKey(clause: FilterClause): string {
	switch (clause.kind) {
		case 'expr': return '$expr';
		case 'field': return clause.path.raw;
		default: return clause.op;
	}
}

function serializeClause(clause: FilterClause): unknown {
	switch (clause.kind) {
		case 'expr': return serializeExpression(clause.expression);
		case 'field': return serializeCondition(clause.condition);
		case 'logical': return clause.raw ?? clause.arms.map(serializeFilter);
		case 'operator': return clause.value;
	}
}

export function serializeCondition(condition: ConditionNode): unknown {
	if (condition.kind === 'equals') return condition.value;
	if (condition.raw) return condition.raw;

	const operators: Plain = {};

	for (const node of condition.ops) operators[node.op] = serializeOperand(node);

	return operators;
}

export function serializeElementMatch(match: ElementMatchNode): unknown {
	return match.kind === 'filter' ? serializeFilter(match.filter) : serializeCondition(match.condition);
}

export function serializeFilter(filter: FilterTree): Plain {
	if (filter.raw) return filter.raw as Plain;

	const result: Plain = {};

	for (const clause of filter.clauses) defineField(result, clauseKey(clause), serializeClause(clause));

	return result;
}

function serializeOperand(node: FilterOperatorNode): unknown {
	switch (node.op) {
		case '$all': return node.raw ?? node.items.map(item => (item.kind === 'value' ? item.value : item.raw ?? { $elemMatch: serializeElementMatch(item.match) }));
		case '$elemMatch': return serializeElementMatch(node.match);
		case '$in':
		case '$nin':
			return node.raw ?? node.values;
		case '$not': return serializeCondition(node.condition);
		default: return node.value;
	}
}
