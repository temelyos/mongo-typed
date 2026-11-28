import type { ArgNode, ExpressionNode, ExprOperatorNode } from './nodes.js';

import { EXPR_OPERATORS } from '../operators/expression.js';

/**
 * What a variable in scope stands for: a stored path (`stored`, the row's own for `ROOT` and `CURRENT`), an element of
 * the list at a stored path (`element`, `base` left out where the list is computed), a value computed from the row
 * (`computed`), or a constant, which reads nothing (`constant`).
 */
type Binding =
	| { readonly base: string, readonly isSystem?: true, readonly kind: 'stored' }
	| { readonly base?: string, readonly kind: 'element' }
	| { readonly kind: 'computed' }
	| { readonly kind: 'constant' };

type Bindings = ReadonlyMap<string, Binding>;

/** What an aggregation expression reads of its row. */
export interface ExpressionReads {
	/** Whether it names a field to read by a string (`$getField`, `$setField`, `$unsetField`) or runs a script. */
	byName: boolean,
	/** Each stored path whose whole value it reads, `''` for the row itself. */
	paths: string[],
	/** Whether it rebinds a system variable (`ROOT`, `CURRENT`, …), which MongoDB honours. */
	rebound: boolean,
	/**
	 * Each read below a variable of its own (`$$line.qty`, `$$doc.a`): the stored path the variable stands for or holds
	 * the elements of (`''` the row's), or `undefined` where it stands for a value computed from the row; and the path
	 * read below it.
	 */
	through: { base: string | undefined, below: string }[],
	/**
	 * Whether it may read a field it names only when it runs: a computed `$getField` name, a script, a variable bound
	 * outside it, or a rebound system variable such as `CURRENT`, which MongoDB honours.
	 */
	uncheckable: boolean
}

const rowBindings: Bindings = new Map<string, Binding>([['CURRENT', { base: '', isSystem: true, kind: 'stored' }], ['ROOT', { base: '', isSystem: true, kind: 'stored' }]]);
const byName: ReadonlySet<string> = new Set(['$getField', '$setField', '$unsetField']);

function argNodes(arg: ArgNode<any> | undefined): ExpressionNode[] {
	if (!arg) return [];

	switch (arg.kind) {
		case 'branches': return arg.branches.flatMap(branch => Object.values(branch.args).flatMap(argNodes));
		case 'literal': return [];
		case 'vars': return arg.vars.map(({ value }) => value);
		default: return [arg];
	}
}

/** What `node` binds a variable to: the stored path it is, a value computed from what it reads, or a constant. */
function bindingOf(node: ExpressionNode, bindings: Bindings, found: ExpressionReads): Binding {
	const paths = found.paths.length;
	const through = found.through.length;
	const wasUncheckable = found.uncheckable;
	const base = expressionPath(node, bindings, found);

	if (base !== undefined) return { base, kind: 'stored' };

	return found.paths.length === paths && found.through.length === through && found.uncheckable === wasUncheckable ? { kind: 'constant' } : { kind: 'computed' };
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
	const current = bindings.get('CURRENT');
	const base = input ? expressionPath(input, bindings, found) : current?.kind === 'stored' ? current.base : undefined;

	if (name === undefined) {
		found.uncheckable = true;
		if (field) read(field, bindings, found);
		if (base !== undefined) found.paths.push(base);

		return undefined;
	}

	return base === undefined ? undefined : storedPath(base, name);
}

/** `ROOT`, `CURRENT`, `NOW` and the rest: a user's variable starts in lower case. */
function isSystemName(name: string): boolean {
	return /^[A-Z]/.test(name);
}

function operatorPath(node: ExprOperatorNode, bindings: Bindings, found: ExpressionReads): string | undefined {
	if ('isOpaque' in EXPR_OPERATORS[node.op]) {
		found.uncheckable = true;
		found.byName = true;
	}
	if (byName.has(node.op)) found.byName = true;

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
						found.rebound = true;
						read(value, bindings, found);
					} else {
						scope.set(name, bindingOf(value, bindings, found));
					}
				}

				const body = args['in'] as ExpressionNode | undefined;

				return body ? expressionPath(body, scope, found) : undefined;
			}
			case '$sortArray': {
				const input = args['input'] as ExpressionNode | undefined;
				const binding: Binding = input ? bindingOf(input, bindings, found) : { kind: 'constant' };
				const sortBy = args['sortBy'];

				if (binding.kind === 'stored') found.paths.push(binding.base);
				// Sorting by the elements' fields names them, below the list.
				if (binding.kind !== 'constant' && sortBy?.kind === 'literal' && sortBy.value !== null && typeof sortBy.value === 'object') {
					for (const key of Object.keys(sortBy.value)) found.through.push({ base: binding.kind === 'stored' ? binding.base : undefined, below: key });
				}

				return undefined;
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

/** Its element variables stand for elements of what `input` reads whole: they add no read of their own but the ones below them. */
function readIteration(op: '$filter' | '$map' | '$reduce', args: Record<string, ArgNode<any> | undefined>, bindings: Bindings, found: ExpressionReads): undefined {
	const scope = new Map(bindings);
	const as = args['as'];
	const name = op === '$reduce' ? 'this' : as?.kind === 'literal' && typeof as.value === 'string' ? as.value : 'this';
	const input = args['input'] as ExpressionNode | undefined;
	const binding: Binding = input ? bindingOf(input, bindings, found) : { kind: 'constant' };

	if (binding.kind === 'stored') found.paths.push(binding.base);

	if (isSystemName(name)) {
		found.uncheckable = true;
		found.rebound = true;
	} else {
		scope.set(name, binding.kind === 'constant' ? binding : binding.kind === 'stored' ? { base: binding.base, kind: 'element' } : { kind: 'element' });
	}
	// $reduce's accumulated value is computed from the elements.
	if (op === '$reduce') scope.set('value', { kind: 'computed' });

	for (const [arg, value] of Object.entries(args)) {
		if (arg !== 'as' && arg !== 'cond' && arg !== 'in' && arg !== 'input') for (const item of argNodes(value)) read(item, bindings, found);
	}

	for (const arg of ['cond', 'in']) {
		for (const item of argNodes(args[arg])) read(item, scope, found);
	}

	return undefined;
}

/** What `expression` reads: `'$path'` operands, and paths through `$$ROOT`, `$$CURRENT`, `$getField` and `$let` variables. */
export function reads(expression: ExpressionNode): ExpressionReads {
	const found: ExpressionReads = { byName: false, paths: [], rebound: false, through: [], uncheckable: false };

	read(expression, rowBindings, found);

	return found;
}

/** The stored path `segments` spell, the row's own (an empty one) left out. */
function storedPath(...segments: string[]): string {
	return segments.filter(segment => segment !== '').join('.');
}

function variablePath(name: string, rest: readonly string[], bindings: Bindings, found: ExpressionReads): string | undefined {
	const binding = bindings.get(name);

	if (!binding) {
		// $$NOW, $$REMOVE and the other system variables read nothing; a user's variable is bound out of sight.
		if (!isSystemName(name)) found.uncheckable = true;

		return undefined;
	}

	const below = rest.join('.');

	// A path below a variable of the expression's own: no rewrite of the paths it names reaches it.
	if (below !== '' && binding.kind !== 'constant' && !(binding.kind === 'stored' && binding.isSystem)) {
		found.through.push({ base: binding.kind === 'computed' ? undefined : binding.base, below });
	}

	return binding.kind === 'stored' ? storedPath(binding.base, ...rest) : undefined;
}
