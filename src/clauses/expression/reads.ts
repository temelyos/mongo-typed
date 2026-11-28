import type { ArgNode, ExpressionNode, ExprOperatorNode } from './nodes.js';

import { EXPR_OPERATORS } from '../operators/expression.js';

/**
 * What a variable in scope stands for: a stored path (the row's own, `''`, for `ROOT` and `CURRENT`), an element of
 * the list at one, a value computed from the row, or a constant, which reads nothing.
 */
type Binding =
	| { readonly base: string, readonly isSystem?: true, readonly kind: 'element' | 'stored' }
	| { readonly kind: 'computed' | 'constant' };

type Bindings = ReadonlyMap<string, Binding>;

/** A read of a variable the expression binds itself (`$$this`, a `$map`'s `as`, `$$value`, a `$let` variable). */
export interface VariableRead {
	/** The stored path it stands for, or holds the elements of (`''` the row's); `undefined` for a value computed from the row. */
	readonly base: string | undefined,
	/** The path read below it, `''` for the variable whole. */
	readonly below: string,
	readonly variable: string
}

/** What an aggregation expression reads of its row. */
export interface ExpressionReads {
	/**
	 * Whether it reads a field by a name it holds as data: `$getField`, `$setField`, `$unsetField`, `$objectToArray` and
	 * `$arrayToObject` (which turn keys into data and back), a `$sortArray` by its elements' fields, or a script.
	 */
	isByName: boolean,
	/**
	 * Whether it reads a field by a name it holds as data that no path traces: all of `isByName` but a `$getField` of a
	 * plain name, which `named` traces.
	 */
	isNameUntraced: boolean,
	/** Whether it rebinds a system variable (`ROOT`, `CURRENT`, …), which MongoDB honours. */
	isRebound: boolean,
	/**
	 * Whether it may read a field it names only when it runs: a script, a `$getField` whose name is computed or isn't a
	 * plain field name (dotted, `$`-prefixed), a rebound system variable, or a variable bound outside it. A `$getField`
	 * of a plain name reads that path, and is checkable.
	 */
	isUncheckable: boolean,
	/**
	 * Each `$getField` of a plain name: the name, and what it reads it from, the input's stored path (`''` the row's, with
	 * no input), `undefined` for a computed input. Its path is in `paths` too.
	 */
	named: { readonly base: string | undefined, readonly name: string }[],
	/** Each stored path whose whole value it reads, `''` for the row itself. */
	paths: string[],
	/**
	 * Of `paths`, each read for its shape alone: asked its size, whether it is a list, or its type (`$size`, `$isArray`,
	 * `$type`). Still read (a size or a type tells something of it), but no field below it. Listed once per such read.
	 */
	shapeOnlyPaths: string[],
	/**
	 * Each read of a variable the expression binds itself: precision on top of `paths`, which already holds what such a
	 * read reaches (the list a `$map` iterates, the path a `$let` variable stands for), never needed for soundness.
	 */
	through: VariableRead[]
}

const rowBindings: Bindings = new Map<string, Binding>([['CURRENT', { base: '', isSystem: true, kind: 'stored' }], ['ROOT', { base: '', isSystem: true, kind: 'stored' }]]);
const byName: ReadonlySet<string> = new Set(['$arrayToObject', '$getField', '$objectToArray', '$setField', '$unsetField']);
/** Operators reading a value for its shape: what it is, whether a list, how long. */
const shapeOperators: ReadonlySet<string> = new Set(['$isArray', '$size', '$type']);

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
	const wasUncheckable = found.isUncheckable;
	const base = expressionPath(node, bindings, found);

	if (base !== undefined) return { base, kind: 'stored' };

	return found.paths.length === paths && found.through.length === through && found.isUncheckable === wasUncheckable ? { kind: 'constant' } : { kind: 'computed' };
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
		found.isUncheckable = true;
		found.isNameUntraced = true;
		if (field) read(field, bindings, found);
		if (base !== undefined) found.paths.push(base);

		return undefined;
	}

	found.named.push({ base, name });

	return base === undefined ? undefined : storedPath(base, name);
}

/** `ROOT`, `CURRENT`, `NOW` and the rest: a user's variable starts in lower case. */
function isSystemName(name: string): boolean {
	return /^[A-Z]/.test(name);
}

function operatorPath(node: ExprOperatorNode, bindings: Bindings, found: ExpressionReads): string | undefined {
	if ('isOpaque' in EXPR_OPERATORS[node.op]) {
		found.isUncheckable = true;
		found.isByName = true;
		found.isNameUntraced = true;
	}
	if (byName.has(node.op)) {
		found.isByName = true;
		// A $getField of a plain name is traced where it is read; every other read by name, not.
		if (node.op !== '$getField') found.isNameUntraced = true;
	}
	// A $sortArray by its elements' fields names them as data.
	if (node.op === '$sortArray' && node.form === 'named') {
		const sortBy = (node.args as Record<string, ArgNode<any> | undefined>)['sortBy'];

		if (sortBy?.kind === 'literal' && sortBy.value !== null && typeof sortBy.value === 'object') {
			found.isByName = true;
			found.isNameUntraced = true;
		}
	}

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
						found.isUncheckable = true;
						found.isRebound = true;
						read(value, bindings, found);
					} else {
						scope.set(name, bindingOf(value, bindings, found));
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

	if (shapeOperators.has(node.op) && node.args.length === 1) {
		const path = expressionPath(node.args[0]!, bindings, found);

		if (path !== undefined) {
			found.paths.push(path);
			found.shapeOnlyPaths.push(path);
		}

		return undefined;
	}

	for (const arg of node.args) read(arg, bindings, found);

	return undefined;
}

function read(node: ExpressionNode, bindings: Bindings, found: ExpressionReads): void {
	const path = expressionPath(node, bindings, found);

	if (path !== undefined) found.paths.push(path);
}

/** Its element variables stand for elements of what `input` reads whole, so they add no read of their own. */
function readIteration(op: '$filter' | '$map' | '$reduce', args: Record<string, ArgNode<any> | undefined>, bindings: Bindings, found: ExpressionReads): undefined {
	const scope = new Map(bindings);
	const as = args['as'];
	const names = op === '$reduce' ? ['this', 'value'] : [as?.kind === 'literal' && typeof as.value === 'string' ? as.value : 'this'];
	const input = args['input'] as ExpressionNode | undefined;
	const binding: Binding = input ? bindingOf(input, bindings, found) : { kind: 'constant' };

	if (binding.kind === 'stored') found.paths.push(binding.base);

	const element: Binding = binding.kind === 'stored' ? { base: binding.base, kind: 'element' } : binding;

	for (const name of names) {
		if (isSystemName(name)) {
			found.isUncheckable = true;
			found.isRebound = true;
		} else {
			// $reduce's accumulated value is computed from the elements.
			scope.set(name, name === 'value' && op === '$reduce' ? { kind: 'computed' } : element);
		}
	}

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
	const found: ExpressionReads = { isByName: false, isNameUntraced: false, isRebound: false, isUncheckable: false, named: [], paths: [], shapeOnlyPaths: [], through: [] };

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
		if (!isSystemName(name)) found.isUncheckable = true;

		return undefined;
	}
	if (binding.kind === 'constant') return undefined;
	if (!('isSystem' in binding && binding.isSystem)) found.through.push({ base: 'base' in binding ? binding.base : undefined, below: rest.join('.'), variable: name });

	return binding.kind === 'stored' ? storedPath(binding.base, ...rest) : undefined;
}
