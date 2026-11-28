import type { ArgNode, ExpressionNode, ExprOperatorNode } from './nodes.js';

import { EXPR_OPERATORS } from '../operators/expression.js';

/** Each variable in scope: the stored path its value is, or `undefined` for a value computed from reads already counted. */
type Bindings = ReadonlyMap<string, string | undefined>;

/** What an aggregation expression reads of its row. */
export interface ExpressionReads {
	/** Each stored path whose whole value it reads, `''` for the row itself. */
	paths: string[],
	/**
	 * Whether it may read a field it names only when it runs: a computed `$getField` name, a script, a variable bound
	 * outside it, or a rebound system variable such as `CURRENT`, which MongoDB honours.
	 */
	uncheckable: boolean
}

const rowBindings: Bindings = new Map([['CURRENT', ''], ['ROOT', '']]);

function argNodes(arg: ArgNode<any> | undefined): ExpressionNode[] {
	if (!arg) return [];

	switch (arg.kind) {
		case 'branches': return arg.branches.flatMap(branch => Object.values(branch.args).flatMap(argNodes));
		case 'literal': return [];
		case 'vars': return arg.vars.map(({ value }) => value);
		default: return [arg];
	}
}

/** The stored path `node`'s value is, left for its user to read; what it reads to compute any other value goes to `found`. */
function expressionPath(node: ExpressionNode, bindings: Bindings, found: ExpressionReads): string | undefined {
	switch (node.kind) {
		case 'array':
			for (const item of node.items) read(item, bindings, found);
			return undefined;
		case 'document':
			for (const { value } of node.entries) read(value, bindings, found);
			return undefined;
		case 'fieldRef': return variablePath('CURRENT', node.path.raw.split('.'), bindings, found);
		case 'operator': return operatorPath(node, bindings, found);
		case 'value': return undefined;
		case 'variable': return variablePath(node.name, node.path ? node.path.raw.split('.') : [], bindings, found);
	}
}

function fieldPath(field: ExpressionNode | undefined, input: ExpressionNode | undefined, bindings: Bindings, found: ExpressionReads): string | undefined {
	const literal = field?.kind === 'operator' && field.op === '$literal' ? field.value : undefined;
	const named = field?.kind === 'value' && typeof field.value === 'string' ? field.value : literal;
	// A name holding a dot or a leading `$` is a key of its own, which no stored path spells.
	const name = typeof named === 'string' && !named.includes('.') && !named.startsWith('$') ? named : undefined;
	const base = input ? expressionPath(input, bindings, found) : bindings.get('CURRENT');

	if (name === undefined) {
		found.uncheckable = true;
		if (field) read(field, bindings, found);
		if (base !== undefined) found.paths.push(base);

		return undefined;
	}

	return base === undefined ? undefined : joinPath(base, name);
}

/** Whether no stored paths stand for what an expression reads: it reads the whole row, or a field it names only when it runs. */
export function hasNoStoredPaths({ paths, uncheckable }: ExpressionReads): boolean {
	return uncheckable || paths.includes('');
}

/** `ROOT`, `CURRENT`, `NOW` and the rest: a user's variable starts in lower case. */
function isSystemName(name: string): boolean {
	return /^[A-Z]/.test(name);
}

function joinPath(...segments: string[]): string {
	return segments.filter(segment => segment !== '').join('.');
}

function operatorPath(node: ExprOperatorNode, bindings: Bindings, found: ExpressionReads): string | undefined {
	if ('isOpaque' in EXPR_OPERATORS[node.op]) found.uncheckable = true;

	if (node.form === 'literal') return undefined;

	if (node.form === 'named') {
		const args = node.args as Record<string, ArgNode<any> | undefined>;

		switch (node.op) {
			case '$filter':
			case '$map':
			case '$reduce':
				return readIteration(node.op, args, bindings, found);
			case '$getField':
				return fieldPath(args['field'] as ExpressionNode | undefined, args['input'] as ExpressionNode | undefined, bindings, found);
			case '$let': {
				const scope = new Map(bindings);
				const vars = args['vars'];

				for (const { name, value } of vars?.kind === 'vars' ? vars.vars : []) {
					if (isSystemName(name)) {
						found.uncheckable = true;
						read(value, bindings, found);
					} else {
						scope.set(name, expressionPath(value, bindings, found));
					}
				}

				const body = args['in'] as ExpressionNode | undefined;

				return body ? expressionPath(body, scope, found) : undefined;
			}
		}

		for (const arg of Object.values(args)) {
			for (const item of argNodes(arg)) read(item, bindings, found);
		}

		return undefined;
	}

	if (node.op === '$getField' && node.form === 'single') return fieldPath(node.args[0], undefined, bindings, found);

	for (const arg of node.args) read(arg, bindings, found);

	return undefined;
}

function read(node: ExpressionNode, bindings: Bindings, found: ExpressionReads): void {
	const path = expressionPath(node, bindings, found);

	if (path !== undefined) found.paths.push(path);
}

/** Its element variables stand for what `input` reads whole, so they add no read of their own. */
function readIteration(op: '$filter' | '$map' | '$reduce', args: Record<string, ArgNode<any> | undefined>, bindings: Bindings, found: ExpressionReads): undefined {
	const scope = new Map(bindings);
	const as = args['as'];
	const names = op === '$reduce' ? ['this', 'value'] : [as?.kind === 'literal' && typeof as.value === 'string' ? as.value : 'this'];

	for (const name of names) {
		if (isSystemName(name)) found.uncheckable = true;
		else scope.set(name, undefined);
	}

	for (const [name, arg] of Object.entries(args)) {
		if (name !== 'as' && name !== 'cond' && name !== 'in') for (const item of argNodes(arg)) read(item, bindings, found);
	}

	for (const name of ['cond', 'in']) {
		for (const item of argNodes(args[name])) read(item, scope, found);
	}

	return undefined;
}

/** What `expression` reads: `'$path'` operands, and paths through `$$ROOT`, `$$CURRENT`, `$getField` and `$let` variables. */
export function reads(expression: ExpressionNode): ExpressionReads {
	const found: ExpressionReads = { paths: [], uncheckable: false };

	read(expression, rowBindings, found);

	return found;
}

function variablePath(name: string, rest: readonly string[], bindings: Bindings, found: ExpressionReads): string | undefined {
	if (!bindings.has(name)) {
		// $$NOW, $$REMOVE and the other system variables read nothing; a user's variable is bound out of sight.
		if (!isSystemName(name)) found.uncheckable = true;

		return undefined;
	}

	const base = bindings.get(name);

	return base === undefined ? undefined : joinPath(base, ...rest);
}
