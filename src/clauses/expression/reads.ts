import type { ArgNode, ExpressionNode, ExprOperatorNode, VariableNode } from './nodes.js';

import { EXPR_OPERATORS } from '../operators/expression.js';

/**
 * What a variable in scope stands for: a stored path (`stored`, the row's own for `ROOT` and `CURRENT`), an element of
 * the list at a stored path (`element` with a `base`), a value computed from the row (`computed`, or an `element` of a
 * computed list, with the stored paths it derives from as `bases`), or a constant, which reads nothing (`constant`).
 */
type Binding =
	| { readonly base: string, readonly isSystem?: true, readonly kind: 'stored' }
	| { readonly base: string, readonly kind: 'element' }
	| { readonly bases: readonly string[], readonly kind: 'computed' | 'element' }
	| { readonly kind: 'constant' };

type Bindings = ReadonlyMap<string, Binding>;

/** A read below a variable of the expression's own. */
export type ThroughRead =
	/** Below a variable standing for a stored path, or an element of the list there: `base`, `''` for the row's. */
	| { readonly base: string, readonly below: string, readonly node?: VariableNode }
	/** Below a variable standing for a value computed from the row: `bases`, the stored paths it derives from. */
	| { readonly bases: readonly string[], readonly below: string, readonly node?: VariableNode };

/** What an aggregation expression reads of its row. */
export interface ExpressionReads {
	/** Whether it names a field to read by a string (`$getField`, `$setField`, `$unsetField`) or runs a script. */
	isByName: boolean,
	/** Whether it rebinds a system variable (`ROOT`, `CURRENT`, …), which MongoDB honours. */
	isRebound: boolean,
	/**
	 * Whether it may read a field it names only when it runs: the summary, true wherever `isByName` or `isRebound` is, a
	 * `$getField` name is computed, or a variable is bound outside the expression.
	 */
	isUncheckable: boolean,
	/**
	 * Of `paths`, each read for less than its fields: a list or a value asked only its size, whether it is a list, or
	 * its type (`$size`, `$isArray`, `$type`), or a list whose elements are read through a variable (`$map`'s input),
	 * those reads in `through`. Listed once per such read.
	 */
	partialPaths: string[],
	/** Each stored path whose whole value it reads, `''` for the row itself. */
	paths: string[],
	/** Each read below a variable of its own (`$$line.qty`, `$$doc.a`), with the variable node it reads through. */
	through: ThroughRead[]
}

const rowBindings: Bindings = new Map<string, Binding>([['CURRENT', { base: '', isSystem: true, kind: 'stored' }], ['ROOT', { base: '', isSystem: true, kind: 'stored' }]]);
const byName: ReadonlySet<string> = new Set(['$getField', '$setField', '$unsetField']);
/** Operators reading a value for what it is, a list, or how long, never the fields below it. */
const containerOperators: ReadonlySet<string> = new Set(['$isArray', '$size', '$type']);

function argNodes(arg: ArgNode<any> | undefined): ExpressionNode[] {
	if (!arg) return [];

	switch (arg.kind) {
		case 'branches': return arg.branches.flatMap(branch => Object.values(branch.args).flatMap(argNodes));
		case 'literal': return [];
		case 'vars': return arg.vars.map(({ value }) => value);
		default: return [arg];
	}
}

/** The stored paths a value derives from, by what reading it added to `found` past `paths` and `through` entries. */
function basesSince(found: ExpressionReads, paths: number, through: number): string[] {
	return [...found.paths.slice(paths), ...found.through.slice(through).flatMap(read => ('base' in read ? [joined(read.base, read.below)] : read.bases))];
}

/** What `node` binds a variable to: the stored path it is, a value computed from what it reads, or a constant. */
function bindingOf(node: ExpressionNode, bindings: Bindings, found: ExpressionReads): Binding {
	const paths = found.paths.length;
	const through = found.through.length;
	const wasUncheckable = found.isUncheckable;
	const base = expressionPath(node, bindings, found);

	if (base !== undefined) return { base, kind: 'stored' };

	// A path below an element (`$$this.subs`) stands for the stored path below the list's: what a nested list's elements are read below.
	const outer = node.kind === 'variable' && node.path ? bindings.get(node.name) : undefined;

	if (outer?.kind === 'element' && 'base' in outer) return { base: joined(outer.base, node.kind === 'variable' ? node.path!.raw : ''), kind: 'stored' };

	const bases = basesSince(found, paths, through);

	return bases.length === 0 && found.isUncheckable === wasUncheckable ? { kind: 'constant' } : { bases, kind: 'computed' };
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
		case 'variable': return variablePath(node.name, node.path ? node.path.raw.split('.') : [], bindings, found, node);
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

/** `below` below `base`, `''` the row's. */
function joined(base: string, below: string): string {
	return base === '' ? below : `${base}.${below}`;
}

function operatorPath(node: ExprOperatorNode, bindings: Bindings, found: ExpressionReads): string | undefined {
	if ('isOpaque' in EXPR_OPERATORS[node.op] || byName.has(node.op)) {
		found.isUncheckable = true;
		found.isByName = true;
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
			case '$sortArray': {
				const input = args['input'] as ExpressionNode | undefined;
				const binding: Binding = input ? bindingOf(input, bindings, found) : { kind: 'constant' };
				const sortBy = args['sortBy'];

				if (binding.kind === 'stored') found.paths.push(binding.base);
				// Sorting by the elements' fields names them, below the list.
				if (binding.kind !== 'constant' && sortBy?.kind === 'literal' && sortBy.value !== null && typeof sortBy.value === 'object') {
					for (const key of Object.keys(sortBy.value)) found.through.push(binding.kind === 'stored' ? { base: binding.base, below: key } : { bases: 'bases' in binding ? binding.bases : [], below: key });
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

	if (containerOperators.has(node.op) && node.args.length === 1) {
		const path = expressionPath(node.args[0]!, bindings, found);

		// A value asked what it is, or how long, whatever its fields.
		if (path !== undefined) {
			found.paths.push(path);
			found.partialPaths.push(path);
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

/** What reading `node` alone finds. */
function readInto(node: ExpressionNode, bindings: Bindings): ExpressionReads {
	const found: ExpressionReads = { isByName: false, isRebound: false, isUncheckable: false, partialPaths: [], paths: [], through: [] };

	read(node, bindings, found);

	return found;
}

/** Its element variables stand for elements of what `input` reads: they add no read of their own but the ones below them. */
function readIteration(op: '$filter' | '$map' | '$reduce', args: Record<string, ArgNode<any> | undefined>, bindings: Bindings, found: ExpressionReads): undefined {
	const scope = new Map(bindings);
	const as = args['as'];
	const name = op === '$reduce' ? 'this' : as?.kind === 'literal' && typeof as.value === 'string' ? as.value : 'this';
	const input = args['input'] as ExpressionNode | undefined;
	const binding: Binding = input ? bindingOf(input, bindings, found) : { kind: 'constant' };

	// The list is read for its elements, which are read through the variable.
	if (binding.kind === 'stored') {
		found.paths.push(binding.base);
		found.partialPaths.push(binding.base);
	}

	const element: Binding = binding.kind === 'constant' ? binding : binding.kind === 'stored' ? { base: binding.base, kind: 'element' } : { bases: 'bases' in binding ? binding.bases : [], kind: 'element' };

	if (isSystemName(name)) {
		found.isUncheckable = true;
		found.isRebound = true;
	} else {
		scope.set(name, element);
	}

	for (const [arg, value] of Object.entries(args)) {
		if (arg !== 'as' && arg !== 'cond' && arg !== 'in' && arg !== 'input') for (const item of argNodes(value)) read(item, bindings, found);
	}

	if (op === '$reduce') {
		// $reduce's accumulated value derives from its elements, its initial value, and what `in` reads beside them.
		const initial = args['initialValue'] as ExpressionNode | undefined;
		const probe = argNodes(args['in']).map(item => readInto(item, new Map(scope).set('value', { bases: [], kind: 'computed' })));
		const bases = [
			...(element.kind === 'element' ? ('base' in element ? [element.base] : element.bases) : []),
			...(initial ? basesSince(readInto(initial, bindings), 0, 0) : []),
			...probe.flatMap(each => basesSince(each, 0, 0))
		];

		scope.set('value', { bases, kind: 'computed' });
	}

	for (const arg of ['cond', 'in']) {
		for (const item of argNodes(args[arg])) read(item, scope, found);
	}

	return undefined;
}

/** What `expression` reads: `'$path'` operands, and paths through `$$ROOT`, `$$CURRENT`, `$getField` and `$let` variables. */
export function reads(expression: ExpressionNode): ExpressionReads {
	return readInto(expression, rowBindings);
}

/** The stored path `segments` spell, the row's own (an empty one) left out. */
function storedPath(...segments: string[]): string {
	return segments.filter(segment => segment !== '').join('.');
}

function variablePath(name: string, rest: readonly string[], bindings: Bindings, found: ExpressionReads, node?: VariableNode): string | undefined {
	const binding = bindings.get(name);

	if (!binding) {
		// $$NOW, $$REMOVE and the other system variables read nothing; a user's variable is bound out of sight.
		if (!isSystemName(name)) found.isUncheckable = true;

		return undefined;
	}
	if (binding.kind === 'constant') return undefined;
	if (binding.kind === 'stored' && binding.isSystem) return storedPath(binding.base, ...rest);

	const below = rest.join('.');

	// A path below a variable of the expression's own, kept with the node it is read through.
	if (below !== '') found.through.push('base' in binding ? { base: binding.base, below, ...(node && { node }) } : { bases: binding.bases, below, ...(node && { node }) });
	// An element read whole is read as the list's elements are.
	else if (binding.kind === 'element' && 'base' in binding) found.paths.push(binding.base);

	return binding.kind === 'stored' ? storedPath(binding.base, ...rest) : undefined;
}
