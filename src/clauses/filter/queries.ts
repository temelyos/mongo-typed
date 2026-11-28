import type { ConditionNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { Context, RootContext, within } from '../context.js';
import { ClauseError } from '../errors.js';
import { ExpressionReads, reads } from '../expression/reads.js';
import { isPlainObject, pathsOverlap } from '../helpers.js';
import { matches, PathMatch } from '../matcher.js';
import { FieldPath, joinFieldPaths } from '../path.js';
import { BsonEquals, isSameBson, isSameValue } from '../same-value.js';

/** A value a filter compares a field with. */
export interface Comparison {
	context: Context,
	/** `$eq` for a value given bare; each item of `$in`, `$nin` and `$all` is its own. */
	op: '$all' | '$eq' | '$gt' | '$gte' | '$in' | '$lt' | '$lte' | '$ne' | '$nin',
	path: FieldPath,
	value: unknown
}

/**
 * What a filter pins:
 * - `mongoSeed`: what MongoDB seeds an upsert's inserted row with, refusing a path pinned twice or beside one below it;
 * - `everyRow`: what every row it matches holds: a scalar equality, or `$eq`'s scalar beside other operators, at the
 *   top level or in `$and` arms; a path pinned to two values pins nothing;
 * - `topLevel`: a scalar equality, alone or by `$eq` alone, at the top level only.
 */
export type EqualityMode = 'everyRow' | 'mongoSeed' | 'topLevel';

/** A path and the value a filter pins it to. */
export interface EqualityPin {
	path: FieldPath,
	value: unknown
}

/** A path a filter names, with its condition and where it sits. */
export interface FieldCondition {
	condition: ConditionNode,
	context: Context,
	/** From the filter's root, through any `$elemMatch`. */
	path: FieldPath
}

/** Every stored path a match can depend on. */
export interface FilterReads extends ExpressionReads {
	/** The clauses that read the row in ways no path names (`$where`, `$text`, `$jsonSchema`). */
	opaque: FilterClause[],
	/** Whether a match reads the whole row: `''` is among `paths`. */
	wholeRow: boolean
}

function collectComparisons(path: FieldPath, condition: ConditionNode, context: Context, found: Comparison[]): void {
	if (condition.kind === 'equals') {
		found.push({ context, op: '$eq', path, value: condition.value });
		return;
	}

	for (const node of condition.ops) {
		switch (node.op) {
			case '$all':
				for (const item of node.items) {
					if (item.kind === 'value') {
						found.push({ context, op: '$all', path, value: item.value });
					} else if (item.match.kind === 'condition') {
						collectComparisons(path, item.match.condition, within(context, 'elemMatch', path), found);
					}
				}
				break;
			case '$elemMatch':
				if (node.match.kind === 'condition') collectComparisons(path, node.match.condition, within(context, 'elemMatch', path), found);
				break;
			case '$eq':
			case '$gt':
			case '$gte':
			case '$lt':
			case '$lte':
			case '$ne':
				found.push({ context, op: node.op, path, value: node.value });
				break;
			case '$in':
			case '$nin':
				for (const value of node.values) found.push({ context, op: node.op, path, value });
				break;
			case '$not':
				if (node.condition.kind === 'operators') collectComparisons(path, node.condition, within(context, 'not'), found);
				break;
		}
	}
}

/** The values `filter` compares each matched path with, through `$not` and `$elemMatch`; every path without `match`. */
export function comparisons(filter: FilterTree, match?: PathMatch): Comparison[] {
	const found: Comparison[] = [];

	walkFields(filter, 'all', RootContext, undefined, (path, condition, context) => {
		if (!match || matches(match, path)) collectComparisons(path, condition, context, found);
	});

	return found;
}

function distinctBson(values: readonly unknown[], equals?: BsonEquals): unknown[] {
	return values.filter((value, index) => values.findIndex(other => isSameBson(other, value, equals)) === index);
}

/** The values `condition` pins its path to, as MongoDB seeds an upsert: `$eq` first, then a `$in` of one distinct value, then `$all`'s. */
function equalities(condition: ConditionNode, equals?: BsonEquals): unknown[] {
	if (condition.kind === 'equals') return condition.value instanceof RegExp ? [] : [condition.value];

	const pinned: unknown[] = [];
	const eq = findOp(condition.ops, '$eq');
	const inList = findOp(condition.ops, '$in');
	const all = findOp(condition.ops, '$all');

	if (eq) pinned.push(eq.value);

	if (inList) {
		const distinct = distinctBson(inList.values, equals);

		if (distinct.length === 1 && !(distinct[0] instanceof RegExp)) pinned.push(distinct[0]);
	}

	if (all) pinned.push(...all.items.flatMap(item => (item.kind === 'value' && !(item.value instanceof RegExp) ? [item.value] : [])));

	return pinned;
}

/**
 * The values `filter` pins its paths to, by `mode` ({@link EqualityMode}). For `mongoSeed`, `equals` compares two strings
 * as the collection's collation does; a path pinned twice is refused as MongoDB refuses it (`MatchedTwice`).
 */
export function equalityPins(filter: FilterTree, mode: EqualityMode, options: { equals?: BsonEquals } = {}): EqualityPin[] {
	switch (mode) {
		case 'everyRow': return everyRowPins(filter, new Map(), new Set());
		case 'mongoSeed': return mongoSeeds(filter, options.equals);
		case 'topLevel': return filter.clauses.flatMap((clause): EqualityPin[] => {
			const value = clause.kind === 'field' ? scalarEquality(clause.condition) : undefined;

			return clause.kind === 'field' && value !== undefined ? [{ path: clause.path, value: value.value }] : [];
		});
	}
}

/** The values `condition` is an equality to, any one of them, when it is nothing more; `undefined` for anything else. */
function equalValues(condition: ConditionNode): undefined | unknown[] {
	if (condition.kind === 'equals') return condition.value instanceof RegExp ? undefined : [condition.value];
	if (condition.ops.length !== 1) return undefined;

	const node = condition.ops[0]!;

	if (node.op === '$eq') return node.value instanceof RegExp ? undefined : [node.value];
	if (node.op === '$in') return node.values.some(value => value instanceof RegExp || (isPlainObject(value) && '$elemMatch' in value)) ? undefined : [...node.values];
	if (node.op === '$all' && node.items.length === 1) return node.items[0]!.kind === 'value' && !(node.items[0]!.value instanceof RegExp) ? [node.items[0]!.value] : undefined;

	return undefined;
}

function everyRowPins(filter: FilterTree, pinned: Map<string, EqualityPin>, conflicting: Set<string>): EqualityPin[] {
	for (const clause of filter.clauses) {
		if (clause.kind === 'logical' && clause.op === '$and') {
			for (const arm of clause.arms) everyRowPins(arm, pinned, conflicting);
			continue;
		}

		if (clause.kind !== 'field' || conflicting.has(clause.path.raw)) continue;

		const operand = clause.condition.kind === 'equals' ? clause.condition.value : findOp(clause.condition.ops, '$eq')?.value;

		if (operand === undefined || !isScalar(operand)) continue;

		const earlier = pinned.get(clause.path.raw);

		if (earlier && !isSameValue(earlier.value, operand)) {
			pinned.delete(clause.path.raw);
			conflicting.add(clause.path.raw);
		} else {
			pinned.set(clause.path.raw, { path: earlier?.path ?? clause.path, value: operand });
		}
	}

	return [...pinned.values()];
}

/**
 * Every path `filter` names, with its condition and logical context, in order: through `$and`, `$or` and `$nor`
 * (only `$and` when `through` is `'and'`), `$not` and `$elemMatch`, also inside `$all`. The keys of a value compared
 * whole are its value, not paths.
 */
export function fieldConditions(filter: FilterTree, options: { through?: 'all' | 'and' } = {}): FieldCondition[] {
	const found: FieldCondition[] = [];

	walkFields(filter, options.through ?? 'all', RootContext, undefined, (path, condition, context) => found.push({ condition, context, path }));

	return found;
}

/** The paths a match of `filter` reads: each path it names, what its `$expr` reads, and `''` for an opaque clause. */
export function filterReads(filter: FilterTree): FilterReads {
	const found: FilterReads = { opaque: [], paths: [], uncheckable: false, wholeRow: false };
	const add = (path: string) => {
		if (!found.paths.includes(path)) found.paths.push(path);
	};

	walkClauses(filter, 'all', RootContext, undefined, (clause, base) => {
		if (clause.kind === 'field') {
			add(joinFieldPaths(base, clause.path).raw);
		} else if (clause.kind === 'expr') {
			const read = reads(clause.expression);

			for (const path of read.paths) add(path);
			if (read.uncheckable) found.uncheckable = true;
		} else if (clause.kind === 'operator' && clause.op !== '$comment' && clause.op !== '$sampleRate') {
			found.opaque.push(clause);
			add('');
		}
	});

	found.wholeRow = found.paths.includes('');

	return found;
}

function findOp<TOp extends FilterOperatorNode['op']>(ops: readonly FilterOperatorNode[], op: TOp): (FilterOperatorNode & { op: TOp }) | undefined {
	return ops.find((node): node is FilterOperatorNode & { op: TOp } => node.op === op);
}

function isScalar(value: unknown): boolean {
	return value === null || typeof value !== 'object' || value instanceof Date;
}

function mongoSeeds(filter: FilterTree, equals?: BsonEquals): EqualityPin[] {
	const seeds: EqualityPin[] = [];
	const collect = (tree: FilterTree): void => {
		for (const clause of tree.clauses) {
			if (clause.kind === 'logical' && clause.op === '$and') {
				for (const arm of clause.arms) collect(arm);
			} else if (clause.kind === 'logical' && clause.op === '$or' && clause.arms.length === 1) {
				collect(clause.arms[0]!);
			} else if (clause.kind === 'logical' && clause.op === '$or') {
				const pinned = orEquality(clause.arms, equals);

				if (pinned) seeds.push(pinned);
			} else if (clause.kind === 'field') {
				for (const value of equalities(clause.condition, equals)) seeds.push({ path: clause.path, value });
			}
		}
	};

	collect(filter);

	for (const [index, { path }] of seeds.entries()) {
		for (const { path: other } of seeds.slice(index + 1)) {
			if (other.raw === path.raw) throw new ClauseError('MatchedTwice', path.raw, `cannot infer query fields to set, path '${path.raw}' is matched twice`);
			if (pathsOverlap(path.raw, other.raw)) {
				const [below, above] = path.raw.length > other.raw.length ? [path.raw, other.raw] : [other.raw, path.raw];

				throw new ClauseError('MatchedTwice', below, `cannot infer query fields to set, both paths '${below}' and '${above}' are matched`);
			}
		}
	}

	return seeds;
}

/** The clauses no path names what they read of: `$where`, `$text`, `$jsonSchema`, and an `$expr` whose reads can't be known. */
export function opaqueNodes(filter: FilterTree): FilterClause[] {
	const found: FilterClause[] = [];

	walkClauses(filter, 'all', RootContext, undefined, (clause) => {
		if (clause.kind === 'operator' && clause.op !== '$comment' && clause.op !== '$sampleRate') found.push(clause);
		if (clause.kind === 'expr' && reads(clause.expression).uncheckable) found.push(clause);
	});

	return found;
}

/**
 * The one path and value an `$or` of several arms pins, as MongoDB reads it: every arm, once nested `$or`s and
 * single-arm `$and`s are unwrapped, an equality on the same one path, all of them to one value.
 */
function orEquality(arms: readonly FilterTree[], equals?: BsonEquals): EqualityPin | undefined {
	const unwrap = (arm: FilterTree): FilterTree[] => {
		const [only, ...others] = arm.clauses;

		if (!only || others.length > 0 || only.kind !== 'logical') return [arm];
		if (only.op === '$or') return only.arms.flatMap(unwrap);
		if (only.op === '$and' && only.arms.length === 1) return unwrap(only.arms[0]!);

		return [arm];
	};
	const values: unknown[] = [];
	let path: FieldPath | undefined;

	for (const arm of arms.flatMap(unwrap)) {
		const [clause, ...others] = arm.clauses;

		if (!clause || others.length > 0 || clause.kind !== 'field') return undefined;

		const equal = (path?.raw ?? clause.path.raw) === clause.path.raw ? equalValues(clause.condition) : undefined;

		if (!equal) return undefined;

		path ??= clause.path;
		values.push(...equal);
	}

	const distinct = distinctBson(values, equals);

	return path !== undefined && distinct.length === 1 ? { path, value: distinct[0] } : undefined;
}

/** The `_id` every row `filter` matches holds, when it pins one string. */
export function pinnedId(filter: FilterTree): string | undefined {
	const pin = equalityPins(filter, 'everyRow').find(({ path }) => path.raw === '_id');

	return typeof pin?.value === 'string' ? pin.value : undefined;
}

/** The scalar `condition` pins its path to by itself: the value, or `$eq` alone. */
function scalarEquality(condition: ConditionNode): undefined | { value: unknown } {
	if (condition.kind === 'equals') return condition.value !== undefined && isScalar(condition.value) ? { value: condition.value } : undefined;

	const [only, ...others] = condition.ops;

	return only?.op === '$eq' && others.length === 0 && only.value !== undefined && isScalar(only.value) ? { value: only.value } : undefined;
}

/** Visits each clause of `filter`, through logical arms and element filters, with the element base it is read below. */
function walkClauses(filter: FilterTree, through: 'all' | 'and', context: Context, base: FieldPath | undefined, visit: (clause: FilterClause, base: FieldPath | undefined, context: Context) => void): void {
	for (const clause of filter.clauses) {
		visit(clause, base, context);

		if (clause.kind === 'logical') {
			if (through === 'and' && clause.op !== '$and') continue;

			const step = clause.op === '$and' ? 'and' : clause.op === '$or' ? 'or' : 'nor';

			for (const arm of clause.arms) walkClauses(arm, through, within(context, step), base, visit);
		} else if (clause.kind === 'field') {
			walkConditionFilters(clause.condition, joinFieldPaths(base, clause.path), through, context, visit);
		}
	}
}

function walkConditionFilters(condition: ConditionNode, path: FieldPath, through: 'all' | 'and', context: Context, visit: (clause: FilterClause, base: FieldPath | undefined, context: Context) => void): void {
	if (condition.kind === 'equals') return;

	for (const node of condition.ops) {
		const matches = node.op === '$elemMatch' ? [node.match] : node.op === '$all' ? node.items.flatMap(item => (item.kind === 'elemMatch' ? [item.match] : [])) : [];

		for (const match of matches) {
			if (match.kind === 'filter') walkClauses(match.filter, through, within(context, 'elemMatch', path), path, visit);
			else walkConditionFilters(match.condition, path, through, within(context, 'elemMatch', path), visit);
		}

		if (node.op === '$not') walkConditionFilters(node.condition, path, through, within(context, 'not'), visit);
	}
}

function walkFields(filter: FilterTree, through: 'all' | 'and', context: Context, base: FieldPath | undefined, visit: (path: FieldPath, condition: ConditionNode, context: Context) => void): void {
	walkClauses(filter, through, context, base, (clause, clauseBase, clauseContext) => {
		if (clause.kind === 'field') visit(joinFieldPaths(clauseBase, clause.path), clause.condition, clauseContext);
	});
}
