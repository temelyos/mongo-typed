import type { AllItemNode, ConditionNode, DeferredNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { ClauseError, isClauseError } from '../errors.js';
import { parseExpression } from '../expression/parse.js';
import { matches, PathMatch } from '../matcher.js';
import { FILTER_OPERATORS, FilterOperatorName, isFieldOperator, isTopOperator } from '../operators/filter.js';
import { childPath, FieldPath, parsePath, PathGrammar, SegmentResolver } from '../path.js';
import { bsonType, isPlainObject, joinPath, kindOf, ownEntries } from '../shared/objects.js';
import { parsedFrom } from '../shared/raw.js';
import { isPositionalSegment } from '../shared/segments.js';
import { DbRefKeys, holdsDbRefKeys, isRegex } from '../shared/values.js';
import { assertConditionShape, assertFieldOperand, assertTopOperand } from './operands.js';

/**
 * Which field clauses a filter's parse leaves for a later one, by another schema: each whose path lies strictly below
 * a path `match` matches (`customer.name` below `customer`; `customer` itself is read as ever), unless `spare` leaves
 * it. Only where every row must satisfy the clause: at the filter's top and in the arms of its `$and`s (`through:
 * 'and'`, the default, where `split` reaches), or at its top alone (`through: 'top'`). Never inside `$or`, `$nor`,
 * `$not` or `$elemMatch`.
 */
export interface FilterDefer {
	/**
	 * The prefixes: `pathMatcher(prefixes, { relation: 'within' })` fits, or a test of a path. The prefix a test is
	 * handed becomes the deferred clause's own: it is read-only, and editing it is unsupported.
	 */
	readonly match: PathMatch,
	/**
	 * Leaves `path`, strictly below the deferred `prefix`, to be read as ever, by the filter's schema: a key the parent
	 * stores under the prefix. Asked once per clause it would defer, with the prefix it would defer below (the shortest
	 * `match` matches) and `path` as the deferred clause would hold it, read without the schema: copies of its own, so
	 * nothing it does reaches the tree. Asked once the key's segments are checked, before its length and its value are.
	 */
	readonly spare?: (path: FieldPath, prefix: FieldPath) => boolean,
	readonly through?: 'and' | 'top'
}

/** How a filter is read: by a schema's resolver, below an element's path (`$elemMatch`, `$pull`), in a grammar. */
export interface FilterScope {
	/** The dotted path the filter sits at, for errors. */
	at: string,
	/** The field clauses left for a later parse, where this scope still defers. */
	defer?: FilterDefer | undefined,
	grammar: Extract<PathGrammar, 'arrayFilter' | 'filter'>,
	/** The segments of the array path an element filter is read below, positional ones left out. */
	prefix: readonly string[],
	/** Under a `$pull`: `top` for its own condition, which takes `$sampleRate`; `below` inside an `$elemMatch` of it. */
	pull?: 'below' | 'top',
	resolve?: SegmentResolver,
	/** The variables an `$expr` may read. */
	variables?: ReadonlySet<string>
}

const logical = new Set(['$and', '$nor', '$or']);

/** The most segments mongod 8.0.17 takes in a filter's path (its probes: 180 taken, 181 refused). */
const MAX_FILTER_PATH = 180;

/**
 * The keys mongod 8.0.17 reads an object led by as a condition on a value (its probes of `$all` and `$pull`), its
 * internal ones among them. Others, `$not` and `$maxDistance` among them, lead a value, or in a `$pull` a filter.
 */
const pathKeywords: ReadonlySet<string> = new Set([
	'$_internalEqHash', '$_internalExprEq', '$_internalExprGt', '$_internalExprGte', '$_internalExprLt',
	'$_internalExprLte', '$_internalSchemaAllElemMatchFromIndex', '$_internalSchemaBinDataEncryptedType',
	'$_internalSchemaBinDataSubType', '$_internalSchemaEq', '$_internalSchemaFmod', '$_internalSchemaMatchArrayIndex',
	'$_internalSchemaMaxItems', '$_internalSchemaMaxLength', '$_internalSchemaMinItems', '$_internalSchemaMinLength',
	'$_internalSchemaObjectMatch', '$_internalSchemaType', '$_internalSchemaUniqueItems', '$all', '$bitsAllClear',
	'$bitsAllSet', '$bitsAnyClear', '$bitsAnySet', '$elemMatch', '$eq', '$exists', '$geoIntersects', '$geoNear',
	'$geoWithin', '$gt', '$gte', '$in', '$lt', '$lte', '$mod', '$ne', '$near', '$nearSphere', '$nin', '$options',
	'$regex', '$size', '$type', '$within'
]);

/** Refuses a value of `$all` at `at` that mongod reads by its first key as an operator: "no $ expressions in $all". */
export function assertAllValue(value: unknown, at: string): void {
	if (!isPlainObject(value)) return;

	const [first] = Object.keys(value);

	if (first !== undefined && isPathKeyword(first)) throw new ClauseError('InvalidOperand', at, 'no $ expressions in $all');
}

/** Refuses `path`, read below `prefix` segments, where it is longer than mongod takes in a filter. */
export function assertFilterPathLength(path: FieldPath, prefix: number, at: string): void {
	if (prefix + path.segments.length > MAX_FILTER_PATH) throw new ClauseError('InvalidClause', at, 'FieldPath is too long');
}

const NEAR_REFUSAL = '$geoNear, $near, and $nearSphere are not allowed in this context, as these operators require sorting geospatial data. If you do not need sort, consider using $geoWithin instead. Check out https://dochub.mongodb.org/core/near-sort-operation and https://dochub.mongodb.org/core/nearSphere-sort-operationfor more details.';

/** The deferral an arm of `op` reads by: its filter's own in an `$and` it reaches through, none in another. */
function armDefer(op: string, scope: FilterScope): FilterDefer | undefined {
	return op === '$and' && scope.defer?.through !== 'top' ? scope.defer : undefined;
}

/**
 * Refuses `op` where mongod refuses it for the scope it sits in: `$near` in an array filter or a `$pull`, `$text` and
 * `$where` in an array filter, `$jsonSchema` in a `$pull`.
 */
function assertInScope(op: string, at: string, scope: FilterScope): void {
	const isNear = op === '$near' || op === '$nearSphere';

	if (isNear && scope.grammar === 'arrayFilter') throw new ClauseError('InvalidClause', at, `Error parsing array filter :: caused by :: ${NEAR_REFUSAL}`);
	if ((op === '$text' || op === '$where' || op === '$jsonSchema') && scope.grammar === 'arrayFilter') throw new ClauseError('InvalidClause', at, `Error parsing array filter :: caused by :: ${op} is not allowed in this context`);
	if (isNear && scope.pull) throw new ClauseError('InvalidClause', at, NEAR_REFUSAL);
	if (op === '$jsonSchema' && scope.pull) throw new ClauseError('InvalidClause', at, '$jsonSchema is not allowed in this context');
}

function copiedPath(path: FieldPath): FieldPath {
	return { ...path, segments: path.segments.map(segment => ({ ...segment })) };
}

/**
 * An element filter holding `$ref`, `$id` or `$db` at its top, as mongod reads one: each of those a field of the
 * element (a DBRef's), compared whole, at a `valueKey` segment, which no path names; its other keys clauses of the
 * element, `$`-prefixed ones refused as top-level operators.
 */
function dbRefMatch(value: Record<string, unknown>, at: string, scope: FilterScope, path: FieldPath): ElementMatchNode {
	const inner = elementScope(scope, at, path);
	const clauses: FilterClause[] = ownEntries(value).map(([key, item]): FilterClause => {
		if (!DbRefKeys.has(key)) return parseClause(key, item, inner);

		const field = childPath({ field: '', raw: '', segments: [] }, { kind: 'valueKey', text: key }, inner.resolve?.(inner.prefix, key).isDeclared);

		assertFilterPathLength(field, inner.prefix.length, joinPath(at, key));

		return { condition: { kind: 'equals', value: item }, kind: 'field', path: field };
	});

	return { filter: parsedFrom({ clauses, kind: 'filter' }, value), kind: 'filter' };
}

/**
 * The clause `key` holds left for a later parse, where a path strictly above it is one `scope` defers below: its key
 * checked as a path alone (unsafe and `$`-prefixed segments, its length), read without the schema, which isn't its;
 * `value` kept as given, checked as plain data of no grammar: no hole, nothing holding itself, any key (its operators
 * and paths are the later parse's). Its depth counts with the filter's. None where `spare` leaves it to be read as ever.
 */
function deferredClause(key: string, value: unknown, at: string, scope: FilterScope): DeferredNode | undefined {
	const { match, spare } = scope.defer!;
	const parts = key.split('.');

	for (let length = 1; length < parts.length; length++) {
		const prefix = keyPath(parts.slice(0, length).join('.'), at, scope);

		if (!matches(match, prefix)) continue;

		const path = keyPath(key, at, { ...scope, resolve: undefined });

		if (spare && isSpared(spare, path, prefix)) return undefined;

		assertFilterPathLength(path, 0, at);

		return { kind: 'deferred', path, prefix, value };
	}

	return undefined;
}

/** The scope a filter on the elements of the array at `path` is read in. */
export function elementScope(scope: FilterScope, at: string, path: FieldPath): FilterScope {
	const pull = scope.pull === 'top' && scope.prefix.length === 0 ? 'top' : scope.pull && 'below';

	return { ...scope, at, defer: undefined, prefix: [...scope.prefix, ...path.segments.filter(segment => !isPositionalSegment(segment)).map(segment => segment.text)], pull };
}

/**
 * Whether `key` leads an object mongod reads as a condition on a value, by its first key: what `$all` refuses as an
 * element, what makes a `$pull`'s object a condition on the element rather than a filter on its fields.
 */
export function isPathKeyword(key: string): boolean {
	return pathKeywords.has(key);
}

/** `spare`'s answer, asked of copies: the paths it is about become the deferred clause's own. */
function isSpared(spare: NonNullable<FilterDefer['spare']>, path: FieldPath, prefix: FieldPath): boolean {
	const spared: unknown = spare(copiedPath(path), copiedPath(prefix));

	if (typeof spared !== 'boolean') throw new TypeError(`parseFilter: expected defer.spare to return a boolean, got ${kindOf(spared)}`);

	return spared;
}

/**
 * `key` read as a path of `scope`'s grammar, refused at its position in the clause (`at`): logical arms and the
 * `$elemMatch` or `$not` it sits below included, so `items.$elemMatch.a.constructor`, not `a.constructor`. A path
 * of exactly `__proto__` is then a real top-level key alone.
 */
function keyPath(key: string, at: string, scope: FilterScope): FieldPath {
	try {
		return parsePath(key, scope.grammar, { prefix: scope.prefix, resolve: scope.resolve });
	} catch (error) {
		if (!isClauseError(error) || error.path === at) throw error;
		throw new ClauseError(error.code, at, error.detail);
	}
}

/**
 * `$all`'s elements, as mongod reads them: matches when the first is led by `$elemMatch`, every one then led by it too;
 * otherwise values, none led by an operator. An element of matches holding keys beside `$elemMatch`, which mongod
 * drops, is refused as mixing them.
 */
function parseAllItems(operand: readonly unknown[], at: string, scope: FilterScope, path: FieldPath): AllItemNode[] {
	const isElemMatch = (item: unknown): item is Record<string, unknown> => isPlainObject(item) && Object.keys(item)[0] === '$elemMatch';
	const isMatchList = operand.length > 0 && isElemMatch(operand[0]);

	return operand.map((item, index) => {
		const itemAt = joinPath(at, String(index));

		if (!isMatchList) {
			assertAllValue(item, itemAt);

			return { kind: 'value', value: item };
		}
		if (!isElemMatch(item)) throw new ClauseError('InvalidOperand', itemAt, '$all/$elemMatch has to be consistent');

		const [, beside] = Object.keys(item);

		if (beside !== undefined) throw new ClauseError('MixedOperators', itemAt, `The $all element at '${itemAt}' holds '${beside}' beside '$elemMatch'`);

		return parsedFrom({ kind: 'elemMatch', match: parseElementMatch(item['$elemMatch'], joinPath(itemAt, '$elemMatch'), scope, path) }, item);
	});
}

function parseClause(key: string, value: unknown, scope: FilterScope): FilterClause {
	const at = joinPath(scope.at, key);

	if (logical.has(key)) {
		if (!Array.isArray(value) || value.length === 0) throw new ClauseError('InvalidOperand', at, `${key} argument must be a non-empty array`);

		return parsedFrom({
			arms: value.map((arm, index) => {
				if (!isPlainObject(arm)) throw new ClauseError('InvalidOperand', joinPath(at, String(index)), `${key} argument's entries must be objects`);

				return parseFilterTree(arm, { ...scope, at: joinPath(at, String(index)), defer: armDefer(key, scope) });
			}),
			kind: 'logical',
			op: key as '$and' | '$nor' | '$or' }, value
		);
	}

	if (key.startsWith('$')) {
		if (!isTopOperator(key)) throw new ClauseError('UnknownOperator', at, `unknown top level operator: ${key}`);

		const spec = FILTER_OPERATORS[key];

		if (key === '$where' && scope.pull === 'top') throw new ClauseError('InvalidClause', at, '$where is not allowed in this context');
		if (scope.prefix.length > 0 && 'isTopLevelOnly' in spec && !(key === '$sampleRate' && scope.pull === 'top')) {
			throw new ClauseError('InvalidClause', at, `${key} can only be applied to the top-level document`);
		}
		assertInScope(key, at, scope);
		if (scope.grammar === 'arrayFilter' && key === '$expr') throw new ClauseError('InvalidClause', at, 'Error parsing array filter :: caused by :: $expr is not allowed in this context');
		if (key === '$expr') return { expression: parseExpression(value, { at, resolve: scope.resolve, variables: scope.variables }), kind: 'expr' };

		assertTopOperand(spec.operand, key, value, at);

		return { kind: 'operator', op: key as Extract<FilterClause, { kind: 'operator' }>['op'], value };
	}

	const deferred = scope.defer && deferredClause(key, value, at, scope);

	if (deferred) return deferred;

	const path = keyPath(key, at, scope);

	assertFilterPathLength(path, scope.prefix.length, at);

	return { condition: parseCondition(value, at, scope, path), kind: 'field', path };
}

/** A field's condition: operators when every key starts with `$`, a value compared whole when none does. */
export function parseCondition(value: unknown, at: string, scope: FilterScope, path: FieldPath): ConditionNode {
	// A DBRef, `$ref` and `$id` among any keys, is compared whole.
	if (isPlainObject(value) && !holdsDbRefKeys(value)) {
		const keys = Object.keys(value);
		const operators = keys.filter(key => key.startsWith('$')).length;

		if (operators > 0 && operators < keys.length) {
			// The first key of the other kind than the first, by name: the value it holds stays out of the words.
			const offending = keys.find(key => key.startsWith('$') !== keys[0]!.startsWith('$'))!;

			throw new ClauseError('MixedOperators', at, `The condition at '${at}' mixes operators and fields: '${offending}' beside '${keys[0]}'`);
		}

		if (operators > 0) return parseOperators(value, at, scope, path);
	}

	return { kind: 'equals', value };
}

/**
 * What an element is matched by, below the array at `path`: a condition on the element when every key is a field
 * operator, otherwise a filter on its fields.
 */
export function parseElementMatch(value: unknown, at: string, scope: FilterScope, path: FieldPath): ElementMatchNode {
	if (!isPlainObject(value)) throw new ClauseError('InvalidOperand', at, `$elemMatch needs an Object, got ${bsonType(value)}`);

	const keys = Object.keys(value);

	if (keys.some(key => DbRefKeys.has(key))) return dbRefMatch(value, at, scope, path);

	const fieldOperators = keys.filter(isFieldOperator).length;

	if (fieldOperators > 0 && fieldOperators < keys.length) {
		const offending = keys.find(key => isFieldOperator(key) !== isFieldOperator(keys[0]!))!;

		throw new ClauseError('MixedOperators', at, `The element condition at '${at}' mixes field operators with fields or filter operators: '${offending}' beside '${keys[0]}'`);
	}

	if (fieldOperators > 0) return { condition: parseOperators(value, at, scope, path), kind: 'condition' };

	return { filter: parseFilterTree(value, elementScope(scope, at, path)), kind: 'filter' };
}

/**
 * `raw` read as a filter, as mongod 8.0 reads one, refusing besides: an object mixing operators with fields, unsafe
 * and `$`-prefixed path segments, and positional segments. A value compared whole is data, whatever its keys. Each
 * operand is checked by its rule in `FILTER_OPERATORS`; where the planner refuses a whole filter, `assertQueryPlan` does.
 */
export function parseFilterTree(raw: unknown, scope: FilterScope = { at: '', grammar: 'filter', prefix: [] }): FilterTree {
	if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', scope.at, `A filter must be an object, got ${bsonType(raw)}`);

	return parsedFrom({ clauses: ownEntries(raw).map(([key, value]) => parseClause(key, value, scope)), kind: 'filter' }, raw);
}

function parseOperator(op: string, operand: unknown, at: string, scope: FilterScope, path: FieldPath): FilterOperatorNode {
	if (!isFieldOperator(op)) throw new ClauseError('UnknownOperator', at, `unknown operator: ${op}`);

	assertInScope(op, at, scope);
	assertFieldOperand(FILTER_OPERATORS[op as FilterOperatorName].operand, op, operand, at, path.raw);

	switch (op) {
		case '$all':
			if (!Array.isArray(operand)) throw new ClauseError('InvalidOperand', at, '$all needs an array');

			return parsedFrom({ items: parseAllItems(operand, at, scope, path), op }, operand);
		case '$elemMatch': return { match: parseElementMatch(operand, at, scope, path), op };
		case '$in':
		case '$nin':
			return parsedFrom({ op, values: operand as unknown[] }, operand as unknown[]);
		case '$not':
			if (isRegex(operand)) return { condition: { kind: 'equals', value: operand }, op };
			if (isPlainObject(operand) && Object.keys(operand).length === 0) throw new ClauseError('InvalidOperand', at, '$not argument must be a non-empty object');
			// `$not` takes operators: a DBRef's keys read as unknown ones.
			if (isPlainObject(operand) && holdsDbRefKeys(operand)) throw new ClauseError('UnknownOperator', at, `unknown operator: ${Object.keys(operand)[0]}`);
			if (isPlainObject(operand) && Object.keys(operand).every(key => key.startsWith('$'))) return { condition: parseCondition(operand, at, scope, path), op };
			if (isPlainObject(operand)) throw new ClauseError('UnknownOperator', at, `unknown operator: ${Object.keys(operand).find(key => !key.startsWith('$'))}`);

			throw new ClauseError('InvalidOperand', at, '$not argument must be a regex or an object');
		default:
			return { op, value: operand } as FilterOperatorNode;
	}
}

function parseOperators(value: Record<string, unknown>, at: string, scope: FilterScope, path: FieldPath): ConditionNode {
	const entries = ownEntries(value);

	for (const [op] of entries) {
		if (!isFieldOperator(op)) throw new ClauseError('UnknownOperator', joinPath(at, op), `unknown operator: ${op}`);
	}
	assertConditionShape(entries, at, path.raw);

	return parsedFrom({ kind: 'operators', ops: entries.map(([op, operand]) => parseOperator(op, operand, joinPath(at, op), scope, path)) }, value);
}
