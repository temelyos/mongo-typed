import type { DocumentNode, DocumentTree } from './document/document.js';
import type { ArgNode, ExpressionNode, NamedArgsNode } from './expression/nodes.js';
import type { ProjectionEntry, ProjectionTree } from './projection/nodes.js';
import type { StageField, StageNode, UpdateEntry, UpdateTree } from './update/nodes.js';

import { canonicalFilter } from './filter/transforms.js';

function canonicalArg(arg: ArgNode<any>): ArgNode<any> {
	switch (arg.kind) {
		case 'branches': return { branches: arg.branches.map(canonicalNamed), kind: 'branches' };
		case 'literal': return arg;
		case 'vars': return { kind: 'vars', vars: arg.vars.map(({ name, value }) => ({ name, value: canonicalExpression(value) })) };
		default: return canonicalExpression(arg);
	}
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
		case '$pull':
			return { match: entry.match.kind === 'filter' ? { filter: canonicalFilter(entry.match.filter), kind: 'filter' } : entry.match, op: '$pull', path: entry.path };
		case '$pullAll': return { op: '$pullAll', path: entry.path, values: entry.values };
		default: return entry;
	}
}

/** `node` rebuilt from its parts, every part as {@link serialize} builds it when nothing was kept as given. */
export function canonicalExpression(node: ExpressionNode): ExpressionNode {
	switch (node.kind) {
		case 'array': return { items: node.items.map(canonicalExpression), kind: 'array' };
		case 'document': return { entries: node.entries.map(({ key, value }) => ({ key, value: canonicalExpression(value) })), kind: 'document' };
		case 'operator': {
			if (node.form === 'literal') return { ...node, raw: undefined };
			if (node.form === 'named') return { ...node, ...canonicalNamed(node as NamedArgsNode<object>), raw: undefined } as ExpressionNode;

			return { ...node, args: node.args.map(canonicalExpression), raw: undefined } as ExpressionNode;
		}
		default: return node;
	}
}

function canonicalFields(fields: readonly StageField[]): StageField[] {
	return fields.map(field => (field.kind === 'nested'
		? { entries: canonicalFields(field.entries), key: field.key, kind: 'nested', path: field.path }
		: { key: field.key, kind: 'value', path: field.path, value: canonicalExpression(field.value) }));
}

function canonicalNamed<TArgs>(named: NamedArgsNode<TArgs>): NamedArgsNode<TArgs> {
	const args: Record<string, ArgNode<any>> = {};

	for (const [name, arg] of Object.entries(named.args) as [string, ArgNode<any>][]) args[name] = canonicalArg(arg);

	return { args: args as NamedArgsNode<TArgs>['args'] };
}

export function canonicalProjection(projection: ProjectionTree): ProjectionTree {
	return { entries: projection.entries.map(canonicalProjectionEntry), grammar: projection.grammar, kind: 'projection', mode: projection.mode };
}

function canonicalProjectionEntry(entry: ProjectionEntry): ProjectionEntry {
	switch (entry.kind) {
		case 'elemMatch': return { filter: canonicalFilter(entry.filter), key: entry.key, kind: 'elemMatch', path: entry.path };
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
		arrayFilters: update.arrayFilters.map(({ filter, identifier }) => ({ filter: canonicalFilter(filter), identifier })),
		clauses: update.clauses.map(({ entries, op }) => ({ entries: entries.map(canonicalEntry), op })),
		form: 'operators',
		kind: 'update'
	};
}
