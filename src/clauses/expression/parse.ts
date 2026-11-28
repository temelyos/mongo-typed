import type { ArgKind, ExprOperatorSpec } from '../operators/expression.js';
import type { ArgNode, ArrayExpressionNode, BranchesArgNode, ExpressionNode, ExprOperatorNode, NamedArgsNode, VarsArgNode } from './nodes.js';

import { ClauseError, isClauseError } from '../errors.js';
import { EXPR_META_KEYWORDS, EXPR_OPERATORS, isExprOperator } from '../operators/expression.js';
import { FieldPath, parsePath, SegmentResolver } from '../path.js';
import { bsonText, bsonType, isPlainObject, joinPath } from '../shared/objects.js';
import { parsedFrom } from '../shared/raw.js';
import { bsonClass, isBsonValue, isDbRef, numericValue } from '../shared/values.js';
import { assertDense } from '../shared/walk.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/** A `Map` read as the document BSON sends it as; a plain object as it is. */
type Entries = [string, unknown][];

/** Where an expression is read: its place, for errors; a schema's resolver for its paths; the variables in scope. */
export interface ExpressionScope {
	at: string,
	resolve?: SegmentResolver,
	variables?: ReadonlySet<string>
}

/** The variables in scope: the system ones, and `bound` by what the expression sits in (a `$lookup`'s `let`). */
export function variablesInScope(bound?: readonly string[]): ReadonlySet<string> | undefined {
	if (bound) assertDense(bound, 'variables');

	return bound && bound.length > 0 ? new Set([...SystemVariables, ...bound]) : undefined;
}

/** The system variables an expression may read outside a `$search` or `$redact` stage. */
export const SystemVariables: ReadonlySet<string> = new Set(['CLUSTER_TIME', 'CURRENT', 'NOW', 'REMOVE', 'ROOT', 'USER_ROLES']);

const NATURAL_PARTS = ['day', 'month', 'year'];
const ISO_PARTS = ['isoDayOfWeek', 'isoWeek', 'isoWeekYear'];
/** The most segments mongod takes in an expression's field path. */
const MAX_FIELD_PATH = 199;

/** Refuses `path`, a field reference's, where it is longer than mongod takes. */
export function assertReferenceLength(path: FieldPath, at: string): void {
	if (path.segments.length > MAX_FIELD_PATH) throw new ClauseError('InvalidClause', at, 'FieldPath is too long');
}

function arityText(op: string, [min, max]: readonly [number, null | number], count: number): string {
	if (min === max) return `Expression ${op} takes exactly ${min} arguments. ${count} were passed in.`;
	if (max === null) return `Expression ${op} takes at least ${min} arguments, but ${count} were passed in.`;

	return `Expression ${op} takes at least ${min} arguments, and at most ${max}, but ${count} were passed in.`;
}

function assertBindingName(name: unknown, at: string): asserts name is string {
	if (typeof name !== 'string' || name === '') throw new ClauseError('InvalidVariable', at, 'empty variable names are not allowed');
	if (isUnsafeKey(name)) throw new ClauseError('UnsafeKey', at, `A variable may not be named '${name}'`);
	// mongod lets CURRENT be rebound, and no other system variable.
	if (name !== 'CURRENT') assertUserVariableName(name, at);
}

function assertCalendar(op: string, names: readonly string[], at: string): void {
	const natural = names.filter(name => NATURAL_PARTS.includes(name));
	const iso = names.filter(name => ISO_PARTS.includes(name));

	if (natural.length > 0 && iso.length > 0) {
		throw new ClauseError('InvalidOperand', at, names.indexOf(natural[0]!) < names.indexOf(iso[0]!) ? `${op} does not allow mixing natural dates with ISO dates` : `${op} does not allow mixing ISO dates with natural dates`);
	}
	if (!names.includes('year') && !names.includes('isoWeekYear')) throw new ClauseError('InvalidOperand', at, `${op} requires either 'year' or 'isoWeekYear' to be present`);
}

function assertDocumentKey(key: string, at: string): void {
	if (key === '') throw new ClauseError('EmptySegment', at, 'FieldPath cannot be constructed with empty string');
	if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', joinPath(at, key), `An expression's document may not name '${key}'`);
	if (key.startsWith('$')) throw new ClauseError('OperatorSegment', joinPath(at, key), `FieldPath field names may not start with '$', given '${key}'.`);
	if (key.includes('.')) throw new ClauseError('InvalidClause', joinPath(at, key), `FieldPath field names may not contain '.', given '${key}'.`);
}

/** A user variable's name, as mongod checks it: a lower-case or non-ASCII letter first, then letters, digits or `_`. */
function assertUserVariableName(name: string, at: string): void {
	const isNonAscii = (char: string) => char.charCodeAt(0) > 127;
	const [first = ''] = name;

	if (!/[a-z]/.test(first) && !isNonAscii(first)) throw new ClauseError('InvalidVariable', at, `'${name}' starts with an invalid character for a user variable name`);

	const bad = [...name].find(char => !/[A-Za-z0-9_]/.test(char) && !isNonAscii(char));

	if (bad !== undefined) throw new ClauseError('InvalidVariable', at, `'${name}' contains an invalid character for a variable name: '${bad}'`);
}

/**
 * Named arguments, each by its kind, kept in the order given. The variables an operator binds are read first, so the
 * arguments that see them (`$let`'s `in`; `$map`'s `in` and `$filter`'s `cond`, by their `as`; `$reduce`'s `in`) are
 * read in a scope holding them, and the rest in the scope outside.
 */
/** `$zip`'s arguments, as mongod checks them. */
function assertZip(given: ReadonlyMap<string, unknown>, at: string): void {
	const isLongest = given.get('useLongestLength');
	const inputs = given.get('inputs');
	const defaults = given.get('defaults');

	if (given.has('useLongestLength') && typeof isLongest !== 'boolean') throw new ClauseError('InvalidOperand', at, `useLongestLength must be a bool, found ${bsonType(isLongest)}`);
	if (!given.has('defaults')) return;
	if (isLongest !== true) throw new ClauseError('InvalidOperand', at, 'cannot specify defaults unless useLongestLength is true');
	if (!Array.isArray(defaults)) throw new ClauseError('InvalidOperand', at, `defaults must be an array of expressions, found ${bsonType(defaults)}`);
	if (Array.isArray(inputs) && inputs.length !== defaults.length) throw new ClauseError('InvalidOperand', at, 'defaults and inputs must have the same length');
}

/** The entries of an object an expression reads as a document or operator, `undefined` for a value. */
export function documentEntries(raw: unknown): Entries | undefined {
	if (raw instanceof Map) return [...(raw as Map<unknown, unknown>).entries()].map(([key, value]) => [String(key), value]);
	if (!isPlainObject(raw) || isBsonValue(raw)) return undefined;

	return Object.keys(raw).map(key => [key, raw[key]]);
}

function isSortDirection(value: unknown): boolean {
	const number = numericValue(value);

	return number === 1 || number === -1;
}

function parseArg(op: string, kind: ArgKind, value: unknown, scope: ExpressionScope): ArgNode<ArgKind> {
	const invalid = (detail: string) => new ClauseError('InvalidOperand', scope.at, detail);

	switch (kind) {
		case 'approximate':
			if (value !== 'approximate') throw invalid('Currently only \'approximate\' can be used as percentile \'method\'.');
			return { kind: 'literal', value };
		case 'branches': return parseBranches(value, scope);
		case 'code':
			if (typeof value !== 'string' && typeof value !== 'function' && bsonClass(value) !== 'Code') throw invalid(`${op} requires its 'body' to be a string or code`);
			return { kind: 'literal', value };
		case 'expr': return parseExpression(value, scope);
		case 'exprList': return Array.isArray(value) ? parseArray(value, scope) : parseExpression(value, scope);
		case 'exprs':
			if (!Array.isArray(value)) throw invalid(`inputs must be an array of expressions, found ${bsonType(value)}`);
			return parseArray(value, scope);
		case 'fieldName': {
			const node = parseExpression(value, scope);
			const constant = node.kind === 'value' ? node.value : node.kind === 'operator' && node.op === '$literal' ? node.value : undefined;

			if (node.kind === 'fieldRef' || node.kind === 'variable') throw invalid(`'${String(value)}' is a field path reference which is not allowed in this context.`);
			if (typeof constant !== 'string') throw invalid(`${op} requires 'field' to evaluate to type String, but got ${bsonType(constant)}`);
			return node;
		}
		case 'js':
			if (value !== 'js') throw invalid('Currently the only supported language specifier is \'js\'.');
			return { kind: 'literal', value };
		case 'literal': return { kind: 'literal', value };
		case 'probabilities': {
			const node = parseExpression(value, scope);
			const isProbability = (item: ExpressionNode) => item.kind !== 'value' || (typeof numericValue(item.value) === 'number' && numericValue(item.value)! >= 0 && numericValue(item.value)! <= 1);

			if (node.kind === 'value' || (node.kind === 'array' && !node.items.every(isProbability))) throw invalid(`The ${op} 'p' field must be an array of numbers from [0.0, 1.0], but found: ${bsonText(value)}`);
			return node;
		}
		case 'sortSpec': {
			const entries = documentEntries(value);

			if (entries === undefined) {
				if (!isSortDirection(value)) throw invalid(typeof value === 'number' || numericValue(value) !== undefined ? 'The $sort element value must be either 1 or -1' : 'The $sort is invalid: use 1/-1 to sort the whole element, or {field:1/-1} to sort embedded fields');
			} else if (entries.length === 0) {
				throw invalid('The sort pattern is empty when it should be a set of fields.');
			} else if (!entries.every(([, direction]) => isSortDirection(direction))) {
				throw invalid('The sort element value must be either 1 or -1');
			}
			return { kind: 'literal', value };
		}
		case 'variable':
			assertBindingName(value, scope.at);
			return { kind: 'literal', value };
		case 'vars': return parseVars(value, scope);
	}
}

function parseArray(raw: readonly unknown[], scope: ExpressionScope): ArrayExpressionNode {
	return parsedFrom({ items: raw.map((item, index) => parseExpression(item, { ...scope, at: joinPath(scope.at, String(index)) })), kind: 'array' }, raw);
}

function parseBranches(value: unknown, scope: ExpressionScope): BranchesArgNode {
	if (!Array.isArray(value)) throw new ClauseError('InvalidOperand', scope.at, `$switch expected an array for 'branches', found: ${bsonType(value)}`);
	if (value.length === 0) throw new ClauseError('InvalidOperand', scope.at, '$switch requires at least one branch');

	return parsedFrom({
		branches: value.map((branch, index) => {
			const at = { ...scope, at: joinPath(scope.at, String(index)) };

			if (!documentEntries(branch)) throw new ClauseError('InvalidOperand', at.at, `$switch expected each branch to be an object, found: ${bsonType(branch)}`);

			return parseNamed('$switch', branch, { args: { case: 'expr', then: 'expr' }, required: ['case', 'then'] }, at) as NamedArgsNode<{ case: 'expr', then: 'expr' }, 'case' | 'then'>;
		}),
		kind: 'branches' }, value
	);
}

/**
 * `raw` read as an aggregation expression, as mongod 8.0 reads one: refuses an operator outside `EXPR_OPERATORS`, an
 * operator object with more than one key, a list of the wrong length, a missing or unknown argument, a constant
 * argument mongod refuses (`$median`'s `method`, `$sortArray`'s `sortBy`, `$meta`'s keyword, ...), a variable name
 * mongod refuses, a variable not in scope, a document key starting with `$` or holding a dot, and the field paths
 * {@link parsePath} refuses. A `Map` is read as the document BSON sends it as.
 */
export function parseExpression(raw: unknown, scope: ExpressionScope = { at: '' }): ExpressionNode {
	if (typeof raw === 'string') return parseString(raw, scope);
	if (Array.isArray(raw)) return parseArray(raw, scope);

	const entries = documentEntries(raw);

	if (!entries) return { kind: 'value', value: raw };
	// An expression reads a DBRef's keys as two operators, and mongod refuses it so.
	if (isPlainObject(raw) && isDbRef(raw)) throw new ClauseError('MixedOperators', scope.at, `An object representing an expression must have exactly one field: ${bsonText(raw)}`);

	const [first] = entries;

	if (first?.[0].startsWith('$')) {
		if (entries.length > 1) {
			throw new ClauseError('MixedOperators', scope.at, `an expression specification must contain exactly one field, the name of the expression. Found ${entries.length} fields in ${bsonText(raw)}`);
		}

		return parseOperator(first[0], first[1], raw as object, scope);
	}

	return parsedFrom({
		entries: entries.map(([key, value]) => {
			assertDocumentKey(key, scope.at);

			return { key, value: parseExpression(value, { ...scope, at: joinPath(scope.at, key) }) };
		}),
		kind: 'document' }, raw as object
	);
}

function parseList(op: string, operand: unknown, raw: object, scope: ExpressionScope, arity?: readonly [number, null | number]): ExprOperatorNode {
	if (!arity) return parsedFrom({ args: [parseExpression(operand, scope)], form: 'single', kind: 'operator', op } as ExprOperatorNode, raw);

	const items: readonly unknown[] = Array.isArray(operand) ? operand : [operand];
	const [min, max] = arity;

	if (items.length < min || (max !== null && items.length > max)) throw new ClauseError('InvalidOperand', scope.at, arityText(op, arity, items.length));

	return Array.isArray(operand)
		? parsedFrom({ args: operand.map((item, index) => parseExpression(item, { ...scope, at: joinPath(scope.at, String(index)) })), form: 'list', kind: 'operator', op } as ExprOperatorNode, raw)
		: parsedFrom({ args: [parseExpression(operand, scope)], form: 'single', kind: 'operator', op } as ExprOperatorNode, raw);
}

function parseNamed(op: string, operand: unknown, spec: { args: Readonly<Record<string, ArgKind>>, required?: readonly string[], rule?: 'calendar' | 'zip' }, scope: ExpressionScope): NamedArgsNode<Record<string, ArgKind>> {
	const entries = documentEntries(operand);

	if (!entries) throw new ClauseError('InvalidOperand', scope.at, `${op} only supports an object as its argument`);

	const given = new Map(entries);
	const unknown = entries.find(([name]) => !Object.hasOwn(spec.args, name));

	if (unknown) throw new ClauseError('InvalidOperand', joinPath(scope.at, unknown[0]), `Unrecognized argument to ${op}: ${unknown[0]}`);

	const missing = spec.required?.find(name => !given.has(name));

	if (missing !== undefined) throw new ClauseError('InvalidOperand', scope.at, `${op} requires '${missing}' to be specified`);
	if (spec.rule === 'calendar') assertCalendar(op, entries.map(([name]) => name), scope.at);
	if (spec.rule === 'zip') assertZip(given, scope.at);

	const parsed = new Map<string, ArgNode<ArgKind>>();
	const read = (name: string, inScope: ExpressionScope) => {
		if (given.has(name)) parsed.set(name, parseArg(op, spec.args[name]!, given.get(name), { ...inScope, at: joinPath(scope.at, name) }));
	};
	const inner = new Set(scope.variables ?? SystemVariables);

	switch (op) {
		case '$filter':
		case '$map':
			read('as', scope);
			inner.add(given.has('as') ? String(given.get('as')) : 'this');
			read(op === '$map' ? 'in' : 'cond', { ...scope, variables: inner });
			break;
		case '$let': {
			read('vars', scope);
			for (const { name } of (parsed.get('vars') as undefined | VarsArgNode)?.vars ?? []) inner.add(name);
			read('in', { ...scope, variables: inner });
			break;
		}
		case '$reduce':
			inner.add('this').add('value');
			read('in', { ...scope, variables: inner });
			break;
	}

	for (const [name] of entries) {
		if (!parsed.has(name)) read(name, scope);
	}

	const args: Record<string, ArgNode<ArgKind>> = {};

	for (const [name] of entries) args[name] = parsed.get(name)!;

	return parsedFrom({ args }, operand as object);
}

function parseOperator(op: string, operand: unknown, raw: object, scope: ExpressionScope): ExprOperatorNode {
	if (!isExprOperator(op)) throw new ClauseError('UnknownOperator', scope.at, `Unrecognized expression '${op}'`);

	const spec: ExprOperatorSpec = EXPR_OPERATORS[op];
	const at = { ...scope, at: joinPath(scope.at, op) };

	switch (spec.shape) {
		case 'args': return parseList(op, operand, raw, at, spec.arity);
		case 'either': {
			const entries = documentEntries(operand);

			if (entries && !entries[0]?.[0].startsWith('$')) return parsedFrom({ ...parseNamed(op, operand, spec, at), form: 'named', kind: 'operator', op } as ExprOperatorNode, raw);
			if (spec.arity && Array.isArray(operand) && spec.arity[0] === 1 && spec.arity[1] === 1 && operand.length !== 1) {
				throw new ClauseError('InvalidOperand', at.at, `${op} accepts exactly one argument if given an array, but was given ${operand.length}`);
			}

			return parseList(op, operand, raw, at, spec.arity);
		}
		case 'empty':
			if (!(isPlainObject(operand) && Object.keys(operand).length === 0) && !(Array.isArray(operand) && operand.length === 0)) throw new ClauseError('InvalidOperand', at.at, `${op} does not currently accept arguments`);

			return parsedFrom({ form: 'literal', kind: 'operator', op, value: operand } as ExprOperatorNode, raw);
		case 'literal':
			if (spec.rule === 'metaKeyword') {
				if (typeof operand !== 'string') throw new ClauseError('InvalidOperand', at.at, '$meta only supports string arguments');
				if (!(EXPR_META_KEYWORDS as readonly string[]).includes(operand)) throw new ClauseError('InvalidOperand', at.at, `Unsupported $meta field: ${operand}`);
			}

			return parsedFrom({ form: 'literal', kind: 'operator', op, value: operand } as ExprOperatorNode, raw);
		case 'named': return parsedFrom({ ...parseNamed(op, operand, spec, at), form: 'named', kind: 'operator', op } as ExprOperatorNode, raw);
		case 'one': return parseList(op, operand, raw, at);
	}
}

function parseString(raw: string, scope: ExpressionScope): ExpressionNode {
	if (!raw.startsWith('$')) return { kind: 'value', value: raw };

	if (raw.startsWith('$$')) {
		const [name = '', ...rest] = raw.slice(2).split('.');

		if (name === '') throw new ClauseError('InvalidVariable', scope.at, 'empty variable names are not allowed');
		if (!(scope.variables ?? SystemVariables).has(name)) throw new ClauseError('UndefinedVariable', scope.at, `Use of undefined variable: ${name}`);

		return rest.length > 0
			? { kind: 'variable', name, path: referencePath(rest.join('.'), raw, scope), raw }
			: { kind: 'variable', name, raw };
	}

	const path = referencePath(raw.slice(1), raw, { ...scope, resolve: scope.resolve });

	assertReferenceLength(path, scope.at);

	return { kind: 'fieldRef', path, raw };
}

function parseVars(value: unknown, scope: ExpressionScope): VarsArgNode {
	const entries = documentEntries(value);

	if (!entries) throw new ClauseError('InvalidOperand', scope.at, 'invalid parameter: expected an object (vars)');

	return parsedFrom({
		kind: 'vars',

		vars: entries.map(([name, item]) => {
			if (isUnsafeKey(name)) throw new ClauseError('UnsafeKey', joinPath(scope.at, name), `A variable may not be named '${name}'`);
			assertBindingName(name, joinPath(scope.at, name));

			return { name, value: parseExpression(item, { ...scope, at: joinPath(scope.at, name) }) };
		})
	}, value as object);
}

/**
 * The path a field or variable reference `raw` names below it, refused where the expression sits (`scope.at`), with
 * the reference in the words: a path the reference names is no key of the clause, so a `'$$ROOT.__proto__'` is
 * never reported as a top-level `__proto__`.
 */
function referencePath(text: string, raw: string, scope: ExpressionScope): FieldPath {
	try {
		return parsePath(text, 'expression', { resolve: raw.startsWith('$$') ? undefined : scope.resolve });
	} catch (error) {
		if (!isClauseError(error)) throw error;
		throw new ClauseError(error.code, scope.at, `${error.detail}, in the reference '${raw}'`);
	}
}
