import type { AllItemNode, ConditionNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { ClauseError } from '../errors.js';
import { parseExpression } from '../expression/parse.js';
import { bsonText, isPlainObject, joinPath, ownEntries } from '../helpers.js';
import { assertLiteral, isDbRef } from '../literal.js';
import { isFieldOperator, isTopOperator } from '../operators/filter.js';
import { FieldPath, parsePath, PathGrammar, SegmentResolver } from '../path.js';

/** How a filter is read: by a schema's resolver, below an element's path (`$elemMatch`, `$pull`), in a grammar. */
export interface FilterScope {
	/** The dotted path the filter sits at, for errors. */
	at: string,
	grammar: Extract<PathGrammar, 'arrayFilter' | 'filter'>,
	/** The segments of the array path an element filter is read below, positional ones left out. */
	prefix: readonly string[],
	resolve?: SegmentResolver
}

const logical = new Set(['$and', '$nor', '$or']);
const topLevelOnly = new Set(['$expr', '$jsonSchema', '$sampleRate', '$text', '$where']);

/** The scope a filter on the elements of the array at `path` is read in. */
export function elementScope(scope: FilterScope, at: string, path: FieldPath): FilterScope {
	const segments = path.segments.filter(segment => segment.kind !== 'all' && segment.kind !== 'filtered' && segment.kind !== 'positional');

	return { ...scope, at, prefix: [...scope.prefix, ...segments.map(segment => segment.text)] };
}

/** @internal An empty filter, for transforms that fold filters. */
export function emptyFilter(): FilterTree {
	return { clauses: [], kind: 'filter' };
}

function parseAllItem(item: unknown, at: string, scope: FilterScope, path: FieldPath): AllItemNode {
	if (isPlainObject(item) && Object.keys(item).length === 1 && Object.hasOwn(item, '$elemMatch')) {
		return { kind: 'elemMatch', match: parseElementMatch(item['$elemMatch'], joinPath(at, '$elemMatch'), scope, path), raw: item };
	}

	assertLiteral(item, at);

	return { kind: 'value', value: item };
}

function parseClause(key: string, value: unknown, scope: FilterScope): FilterClause {
	const at = joinPath(scope.at, key);

	if (logical.has(key)) {
		if (!Array.isArray(value) || value.length === 0) throw new ClauseError('InvalidOperand', at, `${key} must be a nonempty array`);

		return {
			arms: value.map((arm, index) => {
				if (!isPlainObject(arm)) throw new ClauseError('InvalidOperand', joinPath(at, String(index)), `${key}/$and/$or entries need to be full objects`);

				return parseFilterTree(arm, { ...scope, at: joinPath(at, String(index)) });
			}),
			kind: 'logical',
			op: key as '$and' | '$nor' | '$or',
			raw: value
		};
	}

	if (key.startsWith('$')) {
		if (!isTopOperator(key)) throw new ClauseError('UnknownOperator', at, `unknown top level operator: ${key}`);
		if (scope.prefix.length > 0 && topLevelOnly.has(key)) throw new ClauseError('InvalidClause', at, `${key} can only be applied to the top-level document`);
		if (key === '$expr') return { expression: parseExpression(value, { at, resolve: scope.resolve }), kind: 'expr' };

		return { kind: 'operator', op: key as Extract<FilterClause, { kind: 'operator' }>['op'], value };
	}

	const path = parsePath(key, scope.grammar, { prefix: scope.prefix, resolve: scope.resolve });

	return { condition: parseCondition(value, at, scope, path), kind: 'field', path };
}

/** A field's condition: operators when every key starts with `$`, a value compared whole when none does. */
export function parseCondition(value: unknown, at: string, scope: FilterScope, path: FieldPath): ConditionNode {
	if (isPlainObject(value) && !isDbRef(value)) {
		const keys = Object.keys(value);
		const operators = keys.filter(key => key.startsWith('$')).length;

		if (operators > 0 && operators < keys.length) {
			throw new ClauseError('MixedOperators', at, `The condition at '${at}' mixes operators and fields: ${bsonText(value)}`);
		}

		if (operators > 0) return { kind: 'operators', ops: ownEntries(value).map(([op, operand]) => parseOperator(op, operand, joinPath(at, op), scope, path)), raw: value };
	}

	assertLiteral(value, at);

	return { kind: 'equals', value };
}

/**
 * What an element is matched by, below the array at `path`: a condition on the element when every key is a field
 * operator, otherwise a filter on its fields.
 */
export function parseElementMatch(value: unknown, at: string, scope: FilterScope, path: FieldPath): ElementMatchNode {
	if (!isPlainObject(value)) throw new ClauseError('InvalidOperand', at, `$elemMatch needs an Object, got ${bsonText(value)}`);

	const keys = Object.keys(value);
	const fieldOperators = keys.filter(isFieldOperator).length;

	if (fieldOperators > 0 && fieldOperators < keys.length) {
		throw new ClauseError('MixedOperators', at, `The element condition at '${at}' mixes field operators with fields or filter operators: ${bsonText(value)}`);
	}

	if (fieldOperators > 0) {
		return { condition: { kind: 'operators', ops: ownEntries(value).map(([op, operand]) => parseOperator(op, operand, joinPath(at, op), scope, path)), raw: value }, kind: 'condition' };
	}

	return { filter: parseFilterTree(value, elementScope(scope, at, path)), kind: 'filter' };
}

/**
 * `raw` read as a filter. Refuses a value that isn't a plain object, an object mixing operators with fields, an
 * operator outside `FILTER_OPERATORS` or in the wrong place, operands of the wrong shape, unsafe and `$`-prefixed path
 * segments, positional segments, and values holding unsafe or `$`-prefixed keys.
 */
export function parseFilterTree(raw: unknown, scope: FilterScope = { at: '', grammar: 'filter', prefix: [] }): FilterTree {
	if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', scope.at, `A filter must be an object, got ${bsonText(raw)}`);

	return { clauses: ownEntries(raw).map(([key, value]) => parseClause(key, value, scope)), kind: 'filter', raw };
}

function parseOperator(op: string, operand: unknown, at: string, scope: FilterScope, path: FieldPath): FilterOperatorNode {
	if (!isFieldOperator(op)) throw new ClauseError('UnknownOperator', at, `unknown operator: ${op}`);

	switch (op) {
		case '$all':
			if (!Array.isArray(operand)) throw new ClauseError('InvalidOperand', at, '$all needs an array');

			return { items: operand.map((item, index) => parseAllItem(item, joinPath(at, String(index)), scope, path)), op, raw: operand };
		case '$elemMatch': return { match: parseElementMatch(operand, at, scope, path), op };
		case '$eq':
		case '$gt':
		case '$gte':
		case '$lt':
		case '$lte':
		case '$ne':
			assertLiteral(operand, at);

			return { op, value: operand };
		case '$in':
		case '$nin':
			if (!Array.isArray(operand)) throw new ClauseError('InvalidOperand', at, `${op} needs an array`);
			assertLiteral(operand, at);

			return { op, raw: operand, values: operand };
		case '$not':
			if (operand instanceof RegExp) return { condition: { kind: 'equals', value: operand }, op };
			if (isPlainObject(operand) && Object.keys(operand).length > 0 && Object.keys(operand).every(key => key.startsWith('$'))) {
				return { condition: parseCondition(operand, at, scope, path), op };
			}

			throw new ClauseError('InvalidOperand', at, '$not needs a regex or a document of operators');
		case '$options':
			if (typeof operand !== 'string') throw new ClauseError('InvalidOperand', at, '$options has to be a string');

			return { op, value: operand };
		case '$regex':
			if (typeof operand !== 'string' && !(operand instanceof RegExp)) throw new ClauseError('InvalidOperand', at, '$regex has to be a string');

			return { op, value: operand };
		default:
			return { op, value: operand };
	}
}
