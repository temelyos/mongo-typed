import type { ArgKind } from '../operators/expression.js';
import type { ArgNode, ArrayExpressionNode, ExpressionNode, ExprOperatorNode, NamedArgsNode } from './nodes.js';

import { ClauseError } from '../errors.js';
import { bsonText, isPlainObject, joinPath } from '../helpers.js';
import { isBsonValue } from '../literal.js';
import { EXPR_OPERATORS, isExprOperator } from '../operators/expression.js';
import { parsePath, SegmentResolver } from '../path.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/** A `Map` read as the document BSON sends it as; a plain object as it is. */
type Entries = [string, unknown][];

/** Where an expression is read: its place in the clause, for errors, and a schema's resolver for its field paths. */
export interface ExpressionScope {
	at: string,
	resolve?: SegmentResolver
}

function assertDocumentKey(key: string, at: string): void {
	if (key === '') throw new ClauseError('EmptySegment', at, 'FieldPath field names may not be empty strings.');
	if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', joinPath(at, key), `An expression's document may not name '${key}'`);
	if (key.startsWith('$')) throw new ClauseError('OperatorSegment', joinPath(at, key), `FieldPath field names may not start with '$', given '${key}'.`);
	if (key.includes('.')) throw new ClauseError('InvalidClause', joinPath(at, key), `FieldPath field names may not contain '.', given '${key}'.`);
}

/** The entries of an object an expression reads as a document or operator, `undefined` for a value. */
export function documentEntries(raw: unknown): Entries | undefined {
	if (raw instanceof Map) return [...(raw as Map<unknown, unknown>).entries()].map(([key, value]) => [String(key), value]);
	if (!isPlainObject(raw) || isBsonValue(raw)) return undefined;

	return Object.keys(raw).map(key => [key, raw[key]]);
}

function parseArg(kind: ArgKind, value: unknown, scope: ExpressionScope): ArgNode<ArgKind> {
	switch (kind) {
		case 'branches': {
			if (!Array.isArray(value)) throw new ClauseError('InvalidOperand', scope.at, '$switch requires an array of branches');

			return {
				branches: value.map((branch, index) => parseNamed('$switch', branch, { case: 'expr', then: 'expr' }, { ...scope, at: joinPath(scope.at, String(index)) }, ['case', 'then'])),
				kind: 'branches',
				raw: value
			};
		}
		case 'expr': return parseExpression(value, scope);
		case 'exprs': {
			if (!Array.isArray(value)) throw new ClauseError('InvalidOperand', scope.at, `Expected an array of expressions, got ${bsonText(value)}`);

			return parseArray(value, scope);
		}
		case 'literal': return { kind: 'literal', value };
		case 'vars': {
			const entries = documentEntries(value);

			if (!entries) throw new ClauseError('InvalidOperand', scope.at, 'invalid parameter: expected an object (vars)');

			return {
				kind: 'vars',
				raw: value as object,
				vars: entries.map(([name, item]) => {
					if (isUnsafeKey(name)) throw new ClauseError('UnsafeKey', joinPath(scope.at, name), `A variable may not be named '${name}'`);

					return { name, value: parseExpression(item, { ...scope, at: joinPath(scope.at, name) }) };
				})
			};
		}
	}
}

function parseArray(raw: readonly unknown[], scope: ExpressionScope): ArrayExpressionNode {
	return { items: raw.map((item, index) => parseExpression(item, { ...scope, at: joinPath(scope.at, String(index)) })), kind: 'array', raw };
}

/**
 * `raw` read as an aggregation expression. Refuses an operator outside `EXPR_OPERATORS`, an operator object with more
 * than one key, an argument a named-argument operator doesn't take, a document key starting with `$` or holding a
 * dot, and field paths {@link parsePath} refuses. A `Map` is read as the document BSON sends it as.
 */
export function parseExpression(raw: unknown, scope: ExpressionScope = { at: '' }): ExpressionNode {
	if (typeof raw === 'string') return parseString(raw, scope);
	if (Array.isArray(raw)) return parseArray(raw, scope);

	const entries = documentEntries(raw);

	if (!entries) return { kind: 'value', value: raw };

	const [first] = entries;

	if (first?.[0].startsWith('$')) {
		if (entries.length > 1) {
			throw new ClauseError('MixedOperators', scope.at, `an expression specification must contain exactly one field, the name of the expression. Found ${entries.length} fields in ${bsonText(raw)}`);
		}

		return parseOperator(first[0], first[1], raw as object, scope);
	}

	return {
		entries: entries.map(([key, value]) => {
			assertDocumentKey(key, scope.at);

			return { key, value: parseExpression(value, { ...scope, at: joinPath(scope.at, key) }) };
		}),
		kind: 'document',
		raw: raw as object
	};
}

function parseNamed(op: string, operand: unknown, args: Readonly<Record<string, ArgKind>>, scope: ExpressionScope, required: readonly string[] = []): NamedArgsNode<Record<string, ArgKind>> {
	const entries = documentEntries(operand);

	if (!entries) throw new ClauseError('InvalidOperand', scope.at, `${op} only supports an object as its argument`);

	const parsed: Record<string, ArgNode<ArgKind>> = {};

	for (const [name, value] of entries) {
		const kind = Object.hasOwn(args, name) ? args[name] : undefined;

		if (kind === undefined) throw new ClauseError('InvalidOperand', joinPath(scope.at, name), `Unrecognized argument to ${op}: ${name}`);

		parsed[name] = parseArg(kind, value, { ...scope, at: joinPath(scope.at, name) });
	}

	const missing = required.find(name => !Object.hasOwn(parsed, name));

	if (missing !== undefined) throw new ClauseError('InvalidOperand', scope.at, `${op} requires '${missing}' to be specified`);

	return { args: parsed, raw: operand as object };
}

function parseOperator(op: string, operand: unknown, raw: object, scope: ExpressionScope): ExprOperatorNode {
	if (!isExprOperator(op)) throw new ClauseError('UnknownOperator', scope.at, `Unrecognized expression '${op}'`);

	const spec = EXPR_OPERATORS[op] as (typeof EXPR_OPERATORS)[keyof typeof EXPR_OPERATORS];
	const at = { ...scope, at: joinPath(scope.at, op) };

	switch (spec.shape) {
		case 'args':
			return (Array.isArray(operand)
				? { args: operand.map((item, index) => parseExpression(item, { ...at, at: joinPath(at.at, String(index)) })), form: 'list', kind: 'operator', op, raw }
				: { args: [parseExpression(operand, at)], form: 'single', kind: 'operator', op, raw }) as ExprOperatorNode;
		case 'either': {
			const entries = documentEntries(operand);

			if (entries && entries.length > 0 && !entries[0]![0].startsWith('$')) {
				return { ...parseNamed(op, operand, spec.args, at, (spec as { required?: readonly string[] }).required), form: 'named', kind: 'operator', op, raw } as ExprOperatorNode;
			}

			return (Array.isArray(operand)
				? { args: operand.map((item, index) => parseExpression(item, { ...at, at: joinPath(at.at, String(index)) })), form: 'list', kind: 'operator', op, raw }
				: { args: [parseExpression(operand, at)], form: 'single', kind: 'operator', op, raw }) as ExprOperatorNode;
		}
		case 'empty':
			if (!isPlainObject(operand) || Object.keys(operand).length > 0) throw new ClauseError('InvalidOperand', at.at, `${op} does not accept arguments`);

			return { form: 'literal', kind: 'operator', op, raw, value: operand } as ExprOperatorNode;
		case 'literal':
			return { form: 'literal', kind: 'operator', op, raw, value: operand } as ExprOperatorNode;
		case 'named':
			return { ...parseNamed(op, operand, spec.args, at, (spec as { required?: readonly string[] }).required), form: 'named', kind: 'operator', op, raw } as ExprOperatorNode;
	}
}

function parseString(raw: string, scope: ExpressionScope): ExpressionNode {
	if (!raw.startsWith('$')) return { kind: 'value', value: raw };

	if (raw.startsWith('$$')) {
		const [name = '', ...rest] = raw.slice(2).split('.');

		if (name === '') throw new ClauseError('EmptySegment', scope.at, `'${raw}' names no variable`);

		return rest.length > 0
			? { kind: 'variable', name, path: parsePath(rest.join('.'), 'expression'), raw }
			: { kind: 'variable', name, raw };
	}

	return { kind: 'fieldRef', path: parsePath(raw.slice(1), 'expression', { resolve: scope.resolve }), raw };
}
