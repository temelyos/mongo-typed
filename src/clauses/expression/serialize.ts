import type { ArgNode, ExpressionNode, NamedArgsNode } from './nodes.js';

import { defineField, Plain } from '../shared/objects.js';

function serializeArg(arg: ArgNode<any>): unknown {
	switch (arg.kind) {
		case 'branches': return arg.raw ?? arg.branches.map(serializeNamed);
		case 'literal': return arg.value;
		case 'vars': {
			if (arg.raw) return arg.raw;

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
		case 'array': return node.raw ?? node.items.map(serializeExpression);
		case 'document': {
			if (node.raw) return node.raw;

			const document: Plain = {};

			for (const { key, value } of node.entries) defineField(document, key, serializeExpression(value));

			return document;
		}
		case 'fieldRef': return `$${node.path.raw}`;
		case 'operator': {
			if (node.raw) return node.raw;

			return { [node.op]: serializeOperand(node) };
		}
		case 'value': return node.value;
		case 'variable': return node.path ? `$$${node.name}.${node.path.raw}` : `$$${node.name}`;
	}
}

/** What `named`'s arguments serialise to, in their order. */
export function serializeNamed(named: NamedArgsNode<object>): object {
	if (named.raw) return named.raw;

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
	}
}
