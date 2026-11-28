/**
 * The structural transforms of a filter: each returns a new tree, sharing every node it leaves alone, and the same tree
 * when it changes nothing. Its output always parses, and a node it leaves alone serialises as it was given.
 */
import type { Context } from '../context.js';
import type { ConditionNode, DeferredNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from '../filter/nodes.js';

import { RootContext, within } from '../context.js';
import { ClauseError } from '../errors.js';
import { parseFilterTree } from '../filter/parse.js';
import { assertQueryPlan } from '../filter/plan.js';
import { serializeFilter } from '../filter/serialize.js';
import { matches, PathMatch } from '../matcher.js';
import { FieldPath, joinFieldPaths } from '../path.js';
import { kept } from '../shared/brand.js';
import { defineField, Plain } from '../shared/objects.js';
import { mapList } from '../shared/walk.js';

/** Where a clause sits: the logical operators and element filters above it, and the array path it is read below. */
export interface ClauseSite {
	/** The array path an element filter (`$elemMatch`) sits below; `undefined` at the filter's root. */
	readonly base?: FieldPath,
	readonly context: Context,
	/** The path from the filter's root, for a field or deferred clause: `base` and the clause's own path. */
	readonly path?: FieldPath
}

/** What a filter's clauses are walked into: logical arms, and the filters of `$elemMatch`, `$all` and `$not`. */
type ClauseVisit = (clause: FilterClause, site: ClauseSite) => readonly FilterClause[] | undefined;

/**
 * The deferred clauses {@link split} took below one prefix, as a filter on what lies there: each key relative to
 * `prefix`, each value as given, ready for the parse by the schema they belong to. That parse's errors name paths
 * relative to `prefix` too; a caller reporting them prefixes them with `prefix.raw`.
 */
export interface DeferredPart {
	readonly filter: Record<string, unknown>,
	readonly prefix: FieldPath
}

/** A clause a filter's field holds: the path and its condition. */
export type FieldClause = Extract<FilterClause, { kind: 'field' }>;

/** What {@link split} returns: the clauses claimed, the rest, and the clauses that hold a claimed one but can't move. */
export interface FilterSplit<TSchema = unknown> {
	/** The deferred clauses among `matched`, grouped by prefix in the order met: see {@link DeferredPart}. */
	readonly deferred: readonly DeferredPart[],
	/** Clauses kept whole in `rest` though the predicate claims a clause inside them: an `$or` or `$nor` arm can't move, nor, `through: 'top'`, an `$and`'s. */
	readonly held: readonly FilterClause[],
	readonly matched: FilterTree<TSchema>,
	readonly rest: FilterTree<TSchema>
}

/** How {@link split} reaches: through the arms of `$and` (`and`, the default), or the filter's top alone (`top`). */
export interface SplitOptions {
	readonly through?: 'and' | 'top'
}

/** Refuses `filter` where two of its clauses would write one key, which an object can't hold. */
function assertDistinct(filter: FilterTree, at: string): void {
	const keys = new Set<string>();

	for (const clause of filter.clauses) {
		const key = keyOf(clause);

		if (keys.has(key)) throw new ClauseError('PathConflict', at === '' ? key : `${at}.${key}`, `The filter would name '${key}' twice`);
		keys.add(key);
	}
}

/** `filter` checked as a parse checks one: it serialises to a filter that parses, and mongod's planner takes it. */
export function checkedFilter<TFilter extends FilterTree>(filter: TFilter): TFilter {
	// A deferred clause's value is a later parse's to check: its key alone is checked here.
	const keys = walkFilter(filter, clause => (clause.kind === 'deferred' ? [{ condition: { kind: 'equals', value: null }, kind: 'field', path: clause.path }] : undefined), RootContext, undefined, false);

	parseFilterTree(serializeFilter(keys));
	assertQueryPlan(filter);

	return filter;
}

/** Whether `predicate` claims a clause anywhere in `clause`'s arms. */
function claimsWithin(clause: Extract<FilterClause, { kind: 'logical' }>, predicate: (clause: FilterClause, site: ClauseSite) => boolean, context: Context): boolean {
	const step = clause.op === '$and' ? 'and' : clause.op === '$or' ? 'or' : 'nor';

	return clause.arms.some(arm => arm.clauses.some((inner) => {
		const site: ClauseSite = { context: within(context, step), ...(hasPath(inner) && { path: inner.path }) };

		return predicate(inner, site) || (inner.kind === 'logical' && claimsWithin(inner, predicate, within(context, step)));
	}));
}

/** The deferred clauses among `clauses`, by prefix: each group one filter, its keys relative to the prefix. */
function deferredParts(clauses: readonly FilterClause[]): DeferredPart[] {
	const groups = new Map<string, { clauses: DeferredNode[], prefix: FieldPath }>();

	for (const clause of clauses) {
		if (clause.kind !== 'deferred') continue;

		const group = groups.get(clause.prefix.raw) ?? { clauses: [], prefix: clause.prefix };

		group.clauses.push(clause);
		groups.set(clause.prefix.raw, group);
	}

	return [...groups.values()].map(({ clauses: group, prefix }) => {
		const entries = group.map(({ path, value }): [string, unknown] => [path.raw.slice(prefix.raw.length + 1), value]);
		const keys = new Set(entries.map(([key]) => key));
		const filter: Plain = {};

		if (keys.size === entries.length) {
			for (const [key, value] of entries) defineField(filter, key, value);
		} else {
			filter['$and'] = entries.map(([key, value]) => {
				const arm: Plain = {};

				defineField(arm, key, value);

				return arm;
			});
		}

		return { filter, prefix };
	});
}

/** `clauses` as one filter: as they are where their keys differ, each in an arm of `$and` where two share one. */
function filterOfClauses<TSchema>(clauses: readonly FilterClause[]): FilterTree<TSchema> {
	const keys = new Set(clauses.map(keyOf));

	if (keys.size === clauses.length) return { clauses, kind: 'filter' };

	return { clauses: [{ arms: clauses.map(clause => ({ clauses: [clause], kind: 'filter' })), kind: 'logical', op: '$and' }], kind: 'filter' };
}

/**
 * `filter` with every `$and` folded into the filter around it where that's the same filter: an arm whose keys no
 * other clause there names is lifted out, clause by clause; an arm whose key another names stays in its `$and`.
 * Arms of `$or` and `$nor` are flattened within.
 */
export function flatten<TFilter extends FilterTree>(filter: TFilter): TFilter {
	const flat = flattenTree(filter);

	return flat === filter ? filter : kept(checkedFilter(flat), filter);
}

function flattenTree<TFilter extends FilterTree>(filter: TFilter): TFilter {
	const keys = new Set<string>();
	const clauses = filter.clauses.map((clause) => {
		if (clause.kind !== 'logical') return clause;

		const arms = mapList(clause.arms, flattenTree);

		return arms === clause.arms ? clause : { ...clause, arms };
	});

	for (const clause of clauses) {
		if (clause.kind !== 'logical' || clause.op !== '$and') keys.add(keyOf(clause));
	}

	const lifted: FilterClause[] = [];
	let isChanged = clauses.some((clause, index) => clause !== filter.clauses[index]);

	for (const clause of clauses) {
		if (clause.kind !== 'logical' || clause.op !== '$and') {
			lifted.push(clause);
			continue;
		}

		const kept: FilterTree[] = [];

		for (const arm of clause.arms) {
			// An arm lifts whole or not at all; its own keys already differ from each other.
			if (arm.clauses.every(inner => !keys.has(keyOf(inner)))) {
				for (const inner of arm.clauses) keys.add(keyOf(inner));
				lifted.push(...arm.clauses);
				isChanged = true;
			} else {
				kept.push(arm);
			}
		}

		if (kept.length > 0) {
			if (keys.has('$and')) throw new ClauseError('PathConflict', '$and', 'The filter would name $and twice');
			keys.add('$and');
			lifted.push(kept.length === clause.arms.length ? clause : { arms: kept, kind: 'logical', op: '$and' });
		}
	}

	return isChanged ? { ...filter, clauses: lifted } : filter;
}

function hasPath(clause: FilterClause): clause is Extract<FilterClause, { kind: 'deferred' | 'field' }> {
	return clause.kind === 'field' || clause.kind === 'deferred';
}

/** The key `clause` writes in its filter. */
function keyOf(clause: FilterClause): string {
	switch (clause.kind) {
		case 'deferred':
		case 'field':
			return clause.path.raw;
		case 'expr': return '$expr';
		case 'logical':
		case 'operator':
			return clause.op;
	}
}

function mapCondition(condition: ConditionNode, path: FieldPath, visit: ClauseVisit, context: Context): ConditionNode {
	if (condition.kind === 'equals') return condition;

	const ops = mapList(condition.ops, (node): FilterOperatorNode => {
		switch (node.op) {
			case '$all': {
				const items = mapList(node.items, item => (item.kind === 'elemMatch' ? withMatch(item, mapElementMatch(item.match, path, visit, context)) : item));

				return items === node.items ? node : { items, op: '$all' };
			}
			case '$elemMatch': {
				const match = mapElementMatch(node.match, path, visit, context);

				return match === node.match ? node : { match, op: '$elemMatch' };
			}
			case '$not': {
				const inner = mapCondition(node.condition, path, visit, within(context, 'not'));

				return inner === node.condition ? node : { condition: inner, op: '$not' };
			}
			default: return node;
		}
	});

	return ops === condition.ops ? condition : { kind: 'operators', ops };
}

function mapElementMatch(match: ElementMatchNode, path: FieldPath, visit: ClauseVisit, context: Context): ElementMatchNode {
	if (match.kind === 'condition') {
		const condition = mapCondition(match.condition, path, visit, within(context, 'elemMatch', path));

		return condition === match.condition ? match : { condition, kind: 'condition' };
	}

	const filter = walkFilter(match.filter, visit, within(context, 'elemMatch', path), path, false);

	return filter === match.filter ? match : { filter, kind: 'filter' };
}

/**
 * `filter` with each field clause at a path `match` matches replaced by what `replace` returns for it: a clause, a list
 * of them, or `null` to drop it (`undefined`, or the clause itself, keeps it). Through logical arms and element
 * filters, each clause read with its site: its path from the root, and the operators and element filters above it.
 * Dropping the last clause of an arm drops the arm from `$and`, the whole `$or` (an empty arm matches every row), and
 * is refused in `$nor`.
 */
export function replaceClauses<TFilter extends FilterTree>(filter: TFilter, match: PathMatch, replace: (clause: FieldClause, site: ClauseSite) => FilterClause | null | readonly FilterClause[] | undefined): TFilter {
	return kept(walkFilter(filter, (clause, site) => {
		if (clause.kind !== 'field' || !matches(match, site.path!)) return undefined;

		const replaced = replace(clause, site);

		if (replaced === undefined || replaced === clause) return undefined;

		return replaced === null ? [] : Array.isArray(replaced) ? replaced : [replaced as FilterClause];
	}), filter);
}

/**
 * `filter` split in two, `matched` holding the clauses `predicate` claims and `rest` the others, so that `matched` and
 * `rest` together match what `filter` matched. Only a clause every row must satisfy can move: one at the filter's top
 * or in an arm of a `$and` (an emptied arm is dropped), or with `through: 'top'` at the top alone. An `$or` or `$nor`
 * holding a claimed clause stays whole in `rest`, and is listed in `held`. Nothing claimed: `rest` is `filter` itself,
 * `matched` empty. The deferred clauses claimed (`FilterParseOptions.defer`) are handed over in `deferred` too, by
 * prefix, as filters relative to it.
 */
export function split<TSchema>(filter: FilterTree<TSchema>, predicate: (clause: FilterClause, site: ClauseSite) => boolean, options: SplitOptions = {}): FilterSplit<TSchema> {
	const matched: FilterClause[] = [];
	const held: FilterClause[] = [];
	const rest = splitTree(filter, predicate, RootContext, matched, held, options.through ?? 'and');

	return {
		deferred: deferredParts(matched),
		held,
		matched: kept(matched.length === 0 ? { clauses: [], kind: 'filter' } : checkedFilter(filterOfClauses<TSchema>(matched)), filter),
		rest: rest === filter ? filter : kept(checkedFilter(rest), filter)
	};
}

function splitTree<TFilter extends FilterTree>(filter: TFilter, predicate: (clause: FilterClause, site: ClauseSite) => boolean, context: Context, matched: FilterClause[], held: FilterClause[], through: 'and' | 'top'): TFilter {
	const rest: FilterClause[] = [];
	let isChanged = false;

	for (const clause of filter.clauses) {
		const site: ClauseSite = { context, ...(hasPath(clause) && { path: clause.path }) };

		if (clause.kind === 'logical' && clause.op === '$and' && through === 'and') {
			const arms = clause.arms.map(arm => splitTree(arm, predicate, within(context, 'and'), matched, held, through));
			const left = arms.filter(arm => arm.clauses.length > 0);

			if (arms.every((arm, index) => arm === clause.arms[index])) {
				rest.push(clause);
			} else {
				isChanged = true;
				if (left.length > 0) rest.push({ arms: left, kind: 'logical', op: '$and' });
			}
		} else if (predicate(clause, site)) {
			matched.push(clause);
			isChanged = true;
		} else {
			if (clause.kind === 'logical' && claimsWithin(clause, predicate, context)) held.push(clause);
			rest.push(clause);
		}
	}

	return isChanged ? { ...filter, clauses: rest } : filter;
}

/**
 * `filter` with each clause `visit` returns clauses for put in its place (none drops it), through logical arms and
 * element filters. An arm left empty is dropped from `$and`; it matches every row in `$or`, so the `$or` is dropped;
 * in `$nor` it would match none, which is refused. An element filter left empty stays, as `{}`.
 */
export function walkFilter<TFilter extends FilterTree>(filter: TFilter, visit: ClauseVisit, context: Context = RootContext, base?: FieldPath, isTop = true): TFilter {
	let isChanged = false;
	const clauses: FilterClause[] = [];

	for (const clause of filter.clauses) {
		const site: ClauseSite = { context, ...(base && { base }), ...(hasPath(clause) && { path: joinFieldPaths(base, clause.path) }) };
		const replaced = visit(clause, site);

		if (replaced) {
			isChanged = true;
			clauses.push(...replaced);
			continue;
		}

		const inner = walkInner(clause, visit, context, base);

		if (inner !== clause) isChanged = true;
		if (inner) clauses.push(inner);
	}

	if (!isChanged) return filter;

	const next = { ...filter, clauses } as TFilter;

	assertDistinct(next, '');

	return isTop ? checkedFilter(next) : next;
}

/** `clause` with what it holds walked: a logical clause's arms, a field's element filters; `undefined` when it drops out. */
export function walkInner(clause: FilterClause, visit: ClauseVisit, context: Context, base?: FieldPath): FilterClause | undefined {
	if (clause.kind === 'field') {
		const condition = mapCondition(clause.condition, joinFieldPaths(base, clause.path), visit, context);

		return condition === clause.condition ? clause : { ...clause, condition };
	}
	if (clause.kind !== 'logical') return clause;

	const step = clause.op === '$and' ? 'and' : clause.op === '$or' ? 'or' : 'nor';
	const arms = mapList(clause.arms, arm => walkFilter(arm, visit, within(context, step, base), base, false));

	if (arms === clause.arms) return clause;

	const left = arms.filter(arm => arm.clauses.length > 0);

	if (left.length < arms.length) {
		if (clause.op === '$or') return undefined;
		if (clause.op === '$nor') throw new ClauseError('InvalidClause', clause.op, 'A $nor arm left with no clause would match no row');
	}

	return left.length === 0 ? undefined : { arms: left, kind: 'logical', op: clause.op };
}

function withMatch<TItem extends { readonly match: ElementMatchNode }>(item: TItem, match: ElementMatchNode): TItem {
	return match === item.match ? item : { ...item, match };
}

/**
 * `filter` without the clauses of top-level operator `op` (`$comment`, `$text`, `$where`, `$jsonSchema`,
 * `$sampleRate`, `$expr`), or those `op` claims, through logical arms and element filters.
 */
export function withoutFilterOperator<TFilter extends FilterTree>(filter: TFilter, op: ((clause: FilterClause) => boolean) | string): TFilter {
	const isDropped = typeof op === 'string' ? (clause: FilterClause) => (clause.kind === 'expr' || clause.kind === 'operator') && keyOf(clause) === op : op;

	return kept(walkFilter(filter, clause => (isDropped(clause) ? [] : undefined)), filter);
}
