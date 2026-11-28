/** Every grammar in canonical form: each node rebuilt from its parts, as `serialize` builds one nothing was kept for. */
import type { DocumentNode, DocumentTree } from './document/nodes.js';
import type { ArgNode, ExpressionNode, NamedArgsNode } from './expression/nodes.js';
import type { ConditionNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './filter/nodes.js';
import type { ProjectionEntry, ProjectionTree } from './projection/nodes.js';
import type { StageField, StageNode, UpdateEntry, UpdateTree } from './update/nodes.js';

function canonicalArg(arg: ArgNode<any>): ArgNode<any> {
	switch (arg.kind) {
		case 'branches': return { branches: arg.branches.map(canonicalNamed), kind: 'branches' };
		case 'literal': return arg;
		case 'vars': return { kind: 'vars', vars: arg.vars.map(({ name, value }) => ({ name, value: canonicalExpression(value) })) };
		default: return canonicalExpression(arg);
	}
}

function canonicalClause(clause: FilterClause): FilterClause {
	switch (clause.kind) {
		case 'deferred': return clause;
		case 'expr': return { expression: canonicalExpression(clause.expression), kind: 'expr' };
		case 'field': return { condition: canonicalCondition(clause.condition), kind: 'field', path: clause.path };
		case 'logical': return { arms: clause.arms.map(canonicalFilter), kind: 'logical', op: clause.op };
		case 'operator': return clause;
	}
}

function canonicalCondition(condition: ConditionNode): ConditionNode {
	if (condition.kind === 'equals') return condition;

	const [only, ...others] = condition.ops;

	// A bare regex is a pattern, and a bare object with `$` keys is operators: only other values mean what `$eq` does.
	if (only?.op === '$eq' && others.length === 0 && !(only.value instanceof RegExp) && !hasOperatorKey(only.value)) return { kind: 'equals', value: only.value };

	return rebuiltOperators(condition);
}

export function canonicalDocument<TSchema>(document: DocumentTree<TSchema>): DocumentTree<TSchema> {
	return { kind: 'item', root: canonicalDocumentNode(document.root) as DocumentTree['root'] };
}

function canonicalDocumentNode(node: DocumentNode): DocumentNode {
	switch (node.kind) {
		case 'array': return { items: node.items.map(canonicalDocumentNode), kind: 'array', path: node.path };
		case 'object': return { entries: node.entries.map(({ key, value }) => ({ key, value: canonicalDocumentNode(value) })), kind: 'object', path: node.path };
		case 'value': return node;
	}
}

function canonicalEntry(entry: UpdateEntry): UpdateEntry {
	switch (entry.op) {
		case '$addToSet':
		case '$push':
			return entry.form === 'each' ? { each: entry.each, form: 'each', modifiers: entry.modifiers, op: entry.op, path: entry.path } : entry;
		case '$pull': return { match: canonicalMatch(entry.match), op: '$pull', path: entry.path };
		case '$pullAll': return { op: '$pullAll', path: entry.path, values: entry.values };
		default: return entry;
	}
}

export function canonicalExpression(node: ExpressionNode): ExpressionNode {
	switch (node.kind) {
		case 'array': return { items: node.items.map(canonicalExpression), kind: 'array' };
		case 'document': return { entries: node.entries.map(({ key, value }) => ({ key, value: canonicalExpression(value) })), kind: 'document' };
		case 'operator': {
			if (node.form === 'literal') return { form: 'literal', kind: 'operator', op: node.op, value: node.value } as ExpressionNode;
			if (node.form === 'named') return { args: canonicalNamed(node as NamedArgsNode<object>).args, form: 'named', kind: 'operator', op: node.op } as ExpressionNode;

			return { args: node.args.map(canonicalExpression), form: node.form, kind: 'operator', op: node.op } as ExpressionNode;
		}
		default: return node;
	}
}

function canonicalFields(fields: readonly StageField[]): StageField[] {
	return fields.map(field => (field.kind === 'nested'
		? { entries: canonicalFields(field.entries), key: field.key, kind: 'nested', path: field.path }
		: { key: field.key, kind: 'value', path: field.path, value: canonicalExpression(field.value) }));
}

/** `filter` canonical: `{ $eq: value }` alone read as `value` where that means the same, `$expr` and element conditions rebuilt. */
export function canonicalFilter<TSchema>(filter: FilterTree<TSchema>): FilterTree<TSchema> {
	return { clauses: filter.clauses.map(canonicalClause), kind: 'filter' };
}

/** An element's match rebuilt; a condition on the element keeps its `$eq`, which bare would read as a filter. */
function canonicalMatch(match: ElementMatchNode): ElementMatchNode {
	if (match.kind === 'filter') return { filter: canonicalFilter(match.filter), kind: 'filter' };

	return { condition: match.condition.kind === 'equals' ? match.condition : rebuiltOperators(match.condition), kind: 'condition' };
}

function canonicalNamed<TArgs, TRequired extends keyof TArgs>(named: NamedArgsNode<TArgs, TRequired>): NamedArgsNode<TArgs, TRequired> {
	const args: Record<string, ArgNode<any>> = {};

	for (const [name, arg] of Object.entries(named.args) as [string, ArgNode<any>][]) args[name] = canonicalArg(arg);

	return { args: args as NamedArgsNode<TArgs, TRequired>['args'] };
}

function canonicalOperator(node: FilterOperatorNode): FilterOperatorNode {
	switch (node.op) {
		case '$all': return { items: node.items.map(item => (item.kind === 'value' ? item : { kind: 'elemMatch', match: canonicalMatch(item.match) })), op: '$all' };
		case '$elemMatch': return { match: canonicalMatch(node.match), op: '$elemMatch' };
		case '$in':
		case '$nin':
			return { op: node.op, values: node.values };
		case '$not': return { condition: node.condition.kind === 'operators' ? rebuiltOperators(node.condition) : node.condition, op: '$not' };
		default: return node;
	}
}

export function canonicalProjection(projection: ProjectionTree): ProjectionTree {
	return { entries: projection.entries.map(canonicalProjectionEntry), grammar: projection.grammar, kind: 'projection', mode: projection.mode };
}

function canonicalProjectionEntry(entry: ProjectionEntry): ProjectionEntry {
	switch (entry.kind) {
		case 'elemMatch': return { key: entry.key, kind: 'elemMatch', match: canonicalMatch(entry.match), path: entry.path };
		case 'expression': return { ...entry, expression: canonicalExpression(entry.expression) };
		case 'flag': return entry;
		case 'meta': return { key: entry.key, keyword: entry.keyword, kind: 'meta', path: entry.path };
		case 'nested': return { entries: entry.entries.map(canonicalProjectionEntry), key: entry.key, kind: 'nested', path: entry.path };
		case 'slice': return { key: entry.key, kind: 'slice', path: entry.path, value: entry.value };
	}
}

function canonicalStage(stage: StageNode): StageNode {
	switch (stage.op) {
		case '$addFields':
		case '$set':
			return { fields: canonicalFields(stage.fields), op: stage.op };
		case '$project': return { op: '$project', projection: canonicalProjection(stage.projection) };
		case '$replaceRoot': return { newRoot: canonicalExpression(stage.newRoot), op: '$replaceRoot' };
		case '$replaceWith': return { op: '$replaceWith', value: canonicalExpression(stage.value) };
		case '$unset': return { op: '$unset', paths: stage.paths, spec: stage.spec };
	}
}

export function canonicalUpdate<TSchema>(update: UpdateTree<TSchema>): UpdateTree<TSchema> {
	if (update.form === 'pipeline') return { form: 'pipeline', kind: 'update', stages: update.stages.map(canonicalStage) };

	return {
		arrayFilters: update.arrayFilters.map(entry => ('kind' in entry ? entry : { filter: canonicalFilter(entry.filter), identifier: entry.identifier })),
		clauses: update.clauses.map(({ entries, op }) => ({ entries: entries.map(canonicalEntry), op })),
		form: 'operators',
		kind: 'update'
	};
}

function hasOperatorKey(value: unknown): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).some(key => key.startsWith('$'));
}

function rebuiltOperators(condition: Extract<ConditionNode, { kind: 'operators' }>): ConditionNode {
	return { kind: 'operators', ops: condition.ops.map(canonicalOperator) };
}
