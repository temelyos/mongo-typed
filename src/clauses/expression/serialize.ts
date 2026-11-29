import type { ArgNode, ExpressionNode, NamedArgsNode } from './nodes.js';

import { unknownNode } from '../shared/brand.js';
import { defineField, Plain } from '../shared/objects.js';
import { sourceOf } from '../shared/raw.js';

function serializeArg(arg: ArgNode<any>): unknown {
	switch (arg.kind) {
		case 'branches': return sourceOf(arg) ?? arg.branches.map(serializeNamed);
		case 'literal': return arg.value;
		case 'vars': {
			if (sourceOf(arg)) return sourceOf(arg);

			const vars: Plain = {};

			for (const { name, value } of arg.vars) defineField(vars, name, serializeExpression(value));

			return vars;
		}
		default: return serializeExpression(arg);
	}
}

/** `node` as the expression it was parsed from: as given where untouched, built from its parts where not. */
export function serializeExpression(node: ExpressionNode): unknown {
	switch (node.kind) {
		case 'array': return sourceOf(node) ?? node.items.map(serializeExpression);
		case 'document': {
			if (sourceOf(node)) return sourceOf(node);

			const document: Plain = {};

			for (const { key, value } of node.entries) defineField(document, key, serializeExpression(value));

			return document;
		}
		case 'fieldRef': return `$${node.path.raw}`;
		case 'operator': {
			if (sourceOf(node)) return sourceOf(node);

			return { [node.op]: serializeOperand(node) };
		}
		case 'value': return node.value;
		case 'variable': return node.path ? `$$${node.name}.${node.path.raw}` : `$$${node.name}`;
		default: return unknownNode(node);
	}
}

/** What `named`'s arguments serialise to, in their order. */
export function serializeNamed(named: NamedArgsNode<object>): object {
	const source = sourceOf<object>(named);

	if (source) return source;

	const operand: Plain = {};

	for (const [name, arg] of Object.entries(named.args) as [string, ArgNode<any>][]) operand[name] = serializeArg(arg);

	return operand;
}

function serializeOperand(node: Extract<ExpressionNode, { kind: 'operator' }>): unknown {
	switch (node.form) {
		case 'list': return node.args.map(serializeExpression);
		case 'literal': return node.value;
		case 'named': return serializeNamed(node);
		case 'single': return serializeExpression(node.args[0]!);
		default: return unknownNode(node, 'form');
	}
}
