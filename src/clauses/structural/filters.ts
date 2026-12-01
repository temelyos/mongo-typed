/**
 * The structural transforms of a filter: each returns a new tree, sharing every node it leaves alone, and the same tree
 * when it changes nothing. A clause a transform adds is parsed where it lands, read as the tree was (its schema, its
 * variables, its depth); what the change can break besides (two clauses on one key, the planner's rules, the depth a
 * wrap adds) is checked; nothing it leaves alone is read again.
 */
import type { Context } from '../context.js';
import type { ConditionNode, DeferredNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from '../filter/nodes.js';
import type { TreeOptions } from '../shared/raw.js';

import { RootContext, within } from '../context.js';
import { ClauseError } from '../errors.js';
import { variablesInScope } from '../expression/parse.js';
import { assertFilterPathLength, parseFilterTree } from '../filter/parse.js';
import { assertQueryPlan } from '../filter/plan.js';
import { clauseKey, serializeClause } from '../filter/serialize.js';
import { matches, PathMatch } from '../matcher.js';
import { FieldPath, joinFieldPaths, parsePath } from '../path.js';
import { asCaller, assertTree, described, kept } from '../shared/brand.js';
import { defineField, kindOf, Plain } from '../shared/objects.js';
import { optionsOf } from '../shared/raw.js';
import { isPositionalSegment } from '../shared/segments.js';
import { assertDepth, assertList, copyChecked, mapList } from '../shared/walk.js';

/**
 * What `replaceClauses`' `replace` returns to put filters in a clause's place, ANDed with the object holding it: the
 * clause drops out and the object matches what it matched, without the clause, and each of `and` besides.
 */
export interface AndedFilters {
	readonly and: readonly FilterTree[],
	/** None: a value with a `kind` is a clause. */
	readonly kind?: never
}

/** Where a clause sits: the logical operators and element filters above it, and the array path it is read below. */
export interface ClauseSite {
	/** The array path an element filter (`$elemMatch`) sits below; `undefined` at the filter's root. */
	readonly base?: FieldPath,
	readonly context: Context,
	/** The path from the filter's root, for a field or deferred clause: `base` and the clause's own path. */
	readonly path?: FieldPath
}

/** The deferred clauses below one prefix, as a filter on what lies there: see {@link deferredParts}. */
export interface DeferredPart {
	readonly prefix: FieldPath,
	readonly raw: Record<string, unknown>
}

/**
 * How {@link deferredParts} meets the deferred clauses and writes each part. `order`: `depth`, the default, each `$and`
 * arm read whole where it sits; `breadth`, level by level, the clauses of each object before the arms of its `$and`s.
 * `merge`: `and`, the default, each clause plain where no key repeats, otherwise every clause in an arm of one `$and`;
 * `firstPlain`, the first clause on a key plain and each repeat in an arm of one `$and`.
 */
export interface DeferredPartsOptions {
	readonly merge?: 'and' | 'firstPlain',
	readonly order?: 'breadth' | 'depth'
}

/** A clause a filter's field holds: the path and its condition. */
export type FieldClause = Extract<FilterClause, { kind: 'field' }>;

/** What {@link split} returns: the clauses claimed, the rest, and the clauses that hold a claimed one but can't move. */
export interface FilterSplit<TSchema = unknown> {
	/**
	 * The clauses kept whole in `rest` though the predicate claims a clause inside them: an `$or` or `$nor` arm can't
	 * move, nor, with `through: 'top'`, an `$and`'s. A caller that must move every claimed clause looks here.
	 */
	readonly held: readonly FilterClause[],
	readonly matched: FilterTree<TSchema>,
	readonly rest: FilterTree<TSchema>
}

/** How {@link split} reaches: through the arms of `$and` (`and`, the default), or the filter's top alone (`top`). */
export interface SplitOptions {
	readonly through?: 'and' | 'top'
}

/** The kinds of a filter's clauses. */
const clauseKinds: ReadonlySet<unknown> = new Set<FilterClause['kind']>(['deferred', 'expr', 'field', 'logical', 'operator']);

/**
 * What a walk does with each clause: clauses to put in its place, arms (parsed where they land) to drop it for and add
 * to its object's `$and`, or `undefined` to walk into it.
 */
interface Walk {
	/** An `$or` arm left empty: drop the `$or`, which then matches every row, or refuse. */
	readonly emptiedOr: 'drop' | 'refuse',
	visit(clause: FilterClause, site: ClauseSite, depth: number): AndedFilters | readonly FilterClause[] | undefined
}

/**
 * `anded`'s filters but the empty ones, which add nothing to the AND, parsed where they land: as arms of an `$and` in
 * the object `depth` levels down, appended to the arms it holds already or alone.
 */
function andedAt(anded: AndedFilters, site: ClauseSite, depth: number, options: TreeOptions): AndedFilters {
	assertList(anded.and, { caller: 'replaceClauses', name: 'and' });

	for (const each of anded.and as readonly unknown[]) assertTree('replaceClauses', each, 'filter');

	const arms = anded.and.filter(each => each.clauses.length > 0);

	if (arms.length === 0) return { and: [] };

	const parsed = parsedAt({ arms, kind: 'logical', op: '$and' }, site, depth, options) as Extract<FilterClause, { kind: 'logical' }>;

	return { and: parsed.arms };
}

/** A part's clauses, plain where no key repeats, otherwise each in an arm of one `$and`. */
function andPart(entries: readonly (readonly [string, unknown])[]): Plain {
	const raw: Plain = {};

	if (new Set(entries.map(([key]) => key)).size === entries.length) {
		for (const [key, value] of entries) defineField(raw, key, value);
	} else {
		raw['$and'] = entries.map(([key, value]) => {
			const arm: Plain = {};

			defineField(arm, key, value);

			return arm;
		});
	}

	return raw;
}

/** Refuses `clause` where, sitting in a filter object `depth` levels down, it would nest past a filter's depth. */
function assertDepthAt(clause: FilterClause, depth: number): void {
	assertDepth(rawOf(clause), clauseKey(clause), 'filter', depth - 1);
}

/** Refuses `filter` where two of its clauses would write one key, which an object can't hold. */
export function assertDistinct(filter: FilterTree): void {
	const keys = new Set<string>();

	for (const clause of filter.clauses) {
		const key = clauseKey(clause);

		if (keys.has(key)) throw new ClauseError('PathConflict', key, `The filter would name '${key}' twice`);
		keys.add(key);
	}
}

/**
 * Refuses what `replace` returned past the types where it is none of a clause, a list of clauses, or filters to AND in
 * (an object with `and` and no `kind`): a caller's mistake, a `TypeError` naming the form meant where it can tell.
 */
function assertReplacement(replaced: unknown): void {
	const refuse = (got: string, hint = '') => new TypeError(`replaceClauses: expected replace to return a clause, a list of clauses, { and: filters }, null or undefined, got ${got}${hint}`);
	const named = (value: unknown) => (typeof value === 'object' && value !== null ? described(value) : kindOf(value));
	const isClause = (value: unknown) => typeof value === 'object' && value !== null && clauseKinds.has((value as { kind?: unknown }).kind);

	if (Array.isArray(replaced)) {
		// By index: a hole, or an undefined item, is no clause either.
		for (let index = 0; index < replaced.length; index++) {
			if (!Object.hasOwn(replaced, index)) throw refuse(`a list with a hole at ${index}`);

			const item: unknown = replaced[index];

			if (!isClause(item)) throw refuse(`a list holding ${named(item)}`, item !== null && typeof item === 'object' && 'and' in item ? ': { and: filters } goes alone, not in a list' : '');
		}

		return;
	}
	if (isClause(replaced)) return;
	if (typeof replaced === 'object' && replaced !== null && (replaced as { kind?: unknown }).kind === undefined && 'and' in replaced) return;

	throw refuse(named(replaced), (replaced as null | { kind?: unknown })?.kind === 'filter' ? ': a filter goes in { and: [filter] }' : '');
}

/** Whether `predicate` claims a clause anywhere in `clause`'s arms. */
function claimsWithin(clause: Extract<FilterClause, { kind: 'logical' }>, predicate: (clause: FilterClause, site: ClauseSite) => boolean, context: Context): boolean {
	const step = clause.op === '$and' ? 'and' : clause.op === '$or' ? 'or' : 'nor';

	return clause.arms.some(arm => arm.clauses.some((inner) => {
		const site: ClauseSite = { context: within(context, step), ...(hasPath(inner) && { path: inner.path }) };

		return predicate(inner, site) || (inner.kind === 'logical' && claimsWithin(inner, predicate, within(context, step)));
	}));
}

function conditionHoldsDeferred(condition: ConditionNode, check?: { isReached: boolean }): boolean {
	if (condition.kind === 'equals') return false;

	const matchHolds = (match: ElementMatchNode): boolean => (match.kind === 'filter' ? match.filter.clauses.map(each => holdsDeferred(each, check)).some(Boolean) : conditionHoldsDeferred(match.condition, check));

	return condition.ops.map((node) => {
		switch (node.op) {
			case '$all': return node.items.map(item => item.kind === 'elemMatch' && matchHolds(item.match)).some(Boolean);
			case '$elemMatch': return matchHolds(node.match);
			case '$not': return conditionHoldsDeferred(node.condition, check);
			default: return false;
		}
	}).some(Boolean);
}

/** The deferred clauses at `filter`'s top and in its `$and` arms, level by level: an object's own before its arms'. */
function deferredBreadthFirst(filter: FilterTree): DeferredNode[] {
	const met: DeferredNode[] = [];
	const trees: FilterTree[] = [filter];

	for (let at = 0; at < trees.length; at++) {
		for (const clause of trees[at]!.clauses) {
			if (clause.kind === 'logical' && clause.op === '$and') trees.push(...clause.arms);
			else if (clause.kind === 'deferred') met.push(clause);
		}
	}

	return met;
}

/** The deferred clauses at `tree`'s top and in its `$and` arms, each arm read whole where it sits, added to `met`. */
function deferredDepthFirst(tree: FilterTree, met: DeferredNode[]): DeferredNode[] {
	for (const clause of tree.clauses) {
		if (clause.kind === 'logical' && clause.op === '$and') {
			for (const arm of clause.arms) deferredDepthFirst(arm, met);
		} else if (clause.kind === 'deferred') {
			met.push(clause);
		}
	}

	return met;
}

/**
 * The deferred clauses of `filter` (`FilterParseOptions.defer`) at its top and in its `$and` arms, grouped by prefix in
 * the order met (`options.order`): each group a filter on what lies below the prefix (written as `options.merge` says),
 * each key relative to it and each value as given, ready for the parse by the schema it belongs to. That parse's errors
 * name paths relative to `prefix` too: a caller reporting them prefixes them with `prefix.raw`. It checks no depth: the
 * later parse holds each part to a filter's.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function deferredParts(filter: FilterTree, options: DeferredPartsOptions = {}): DeferredPart[] {
	assertTree('deferredParts', filter, 'filter');

	const { merge, order } = partsOptions(options);
	const met = order === 'breadth' ? deferredBreadthFirst(filter) : deferredDepthFirst(filter, []);
	const groups = new Map<string, DeferredNode[]>();

	for (const clause of met) {
		const group = groups.get(clause.prefix.raw);

		if (group) group.push(clause);
		else groups.set(clause.prefix.raw, [clause]);
	}

	return [...groups.values()].map((clauses) => {
		const { prefix } = clauses[0]!;
		const entries = clauses.map(({ path, value }): [string, unknown] => [path.raw.slice(prefix.raw.length + 1), value]);

		return { prefix, raw: merge === 'firstPlain' ? firstPlainPart(entries) : andPart(entries) };
	});
}

/** `filter` as a transform gives it back: the same tree when nothing changed, otherwise read as `filter` was. */
function finish<TFilter extends FilterTree>(next: TFilter, filter: TFilter): TFilter {
	return next === filter ? filter : kept(next, filter);
}

/** A part's clauses, the first on each key plain and each repeat in an arm of one `$and`, which sits where the first repeat was met. */
function firstPlainPart(entries: readonly (readonly [string, unknown])[]): Plain {
	const raw: Plain = {};
	const keys = new Set<string>();
	let and: Plain[] | undefined;

	for (const [key, value] of entries) {
		if (!keys.has(key)) {
			keys.add(key);
			defineField(raw, key, value);
			continue;
		}

		const arm: Plain = {};

		defineField(arm, key, value);
		if (!and) raw['$and'] = and = [];
		and.push(arm);
	}

	return raw;
}

/**
 * `filter` with its `$and`s folded into the filter around them where that's the same filter: an arm whose keys no other
 * clause there names is lifted out, clause by clause, and so is an `$and` it holds, arm by arm; the arms left, whose
 * keys another clause names, go together in one `$and`. Arms of `$or` and `$nor` are flattened within. It only
 * lifts clauses and never adds one, so it refuses no filter a parse takes.
 */
export function flatten<TFilter extends FilterTree>(filter: TFilter): TFilter {
	assertTree('flatten', filter, 'filter');

	return finish(flattenTree(filter), filter);
}

function flattenTree<TFilter extends FilterTree>(filter: TFilter): TFilter {
	const clauses = filter.clauses.map((clause) => {
		if (clause.kind !== 'logical') return clause;

		const arms = mapList(clause.arms, flattenTree);

		return arms === clause.arms ? clause : { ...clause, arms };
	});
	const top = clauses.filter(clause => clause.kind !== 'logical' || clause.op !== '$and');
	const and = clauses.find((clause): clause is Extract<FilterClause, { kind: 'logical' }> => clause.kind === 'logical' && clause.op === '$and');
	let isChanged = clauses.some((clause, index) => clause !== filter.clauses[index]);

	if (!and) return isChanged ? { ...filter, clauses } : filter;

	const keys = new Set(top.map(clauseKey));
	const queue = [...and.arms];
	const left: FilterTree[] = [];

	while (queue.length > 0) {
		const arm = queue.shift()!;
		const inner = arm.clauses.find((clause): clause is Extract<FilterClause, { kind: 'logical' }> => clause.kind === 'logical' && clause.op === '$and');
		const others = arm.clauses.filter(clause => clause !== inner);

		// An arm's own keys already differ: it lifts whole, its $and arm by arm, or stays.
		if (others.some(clause => keys.has(clauseKey(clause)))) {
			left.push(arm);
			continue;
		}

		for (const clause of others) keys.add(clauseKey(clause));
		top.push(...others);
		if (inner) queue.push(...inner.arms);
		isChanged = true;
	}

	if (!isChanged) return filter;
	if (left.length > 0) top.push(left.length === and.arms.length && left.every((arm, index) => arm === and.arms[index]) ? and : { arms: left, kind: 'logical', op: '$and' });

	return { ...filter, clauses: top };
}

function hasPath(clause: FilterClause): clause is Extract<FilterClause, { kind: 'deferred' | 'field' }> {
	return clause.kind === 'field' || clause.kind === 'deferred';
}

/**
 * Whether `clause` holds a deferred clause, anywhere: is one, or has one in a logical arm or an element filter. With
 * `isReached` false, where one sits where deferral doesn't reach (inside `$or`, `$nor`, `$not` or `$elemMatch`), it is
 * refused: only the top and `$and` arms keep a clause every row must satisfy.
 */
export function holdsDeferred(clause: FilterClause, check?: { isReached: boolean }): boolean {
	switch (clause.kind) {
		case 'deferred':
			if (check && !check.isReached) throw new ClauseError('TransformRefused', clause.path.raw, `A deferred clause can't sit at '${clause.path.raw}' inside $or, $nor, $not or $elemMatch: deferral reaches the top and $and arms alone`);
			return true;
		case 'field': return conditionHoldsDeferred(clause.condition, check && { isReached: false });
		case 'logical': {
			const inner = check && { isReached: check.isReached && clause.op === '$and' };

			return clause.arms.map(arm => arm.clauses.map(each => holdsDeferred(each, inner)).some(Boolean)).some(Boolean);
		}
		default: return false;
	}
}

/** Whether `replaced` is filters to AND in, not a clause (each has its `kind`) or a list of them. */
function isAnded(replaced: AndedFilters | FilterClause | readonly FilterClause[]): replaced is AndedFilters {
	return !Array.isArray(replaced) && (replaced as { kind?: unknown }).kind === undefined && 'and' in replaced;
}

/** Whether `filter` matches every row by its shape: it holds no clause, or only `$and`s and `$or`s whose every arm does. */
function isVacuous(filter: FilterTree): boolean {
	return filter.clauses.every(clause => clause.kind === 'logical' && clause.op !== '$nor' && clause.arms.every(isVacuous));
}

function mapCondition(condition: ConditionNode, path: FieldPath, walk: Walk, context: Context, depth: number): ConditionNode {
	if (condition.kind === 'equals') return condition;

	const ops = mapList(condition.ops, (node): FilterOperatorNode => {
		switch (node.op) {
			case '$all': {
				// The list, an item, then the item's $elemMatch object.
				const items = mapList(node.items, item => (item.kind === 'elemMatch' ? withMatch(item, mapElementMatch(item.match, path, walk, context, depth + 3)) : item));

				return items === node.items ? node : { items, op: '$all' };
			}
			case '$elemMatch': {
				const match = mapElementMatch(node.match, path, walk, context, depth + 1);

				return match === node.match ? node : { match, op: '$elemMatch' };
			}
			case '$not': {
				const inner = mapCondition(node.condition, path, walk, within(context, 'not'), depth + 1);

				return inner === node.condition ? node : { condition: inner, op: '$not' };
			}
			default: return node;
		}
	});

	return ops === condition.ops ? condition : { kind: 'operators', ops };
}

function mapElementMatch(match: ElementMatchNode, path: FieldPath, walk: Walk, context: Context, depth: number): ElementMatchNode {
	if (match.kind === 'condition') {
		const condition = mapCondition(match.condition, path, walk, within(context, 'elemMatch', path), depth);

		return condition === match.condition ? match : { condition, kind: 'condition' };
	}

	const filter = walkFilter(match.filter, walk, within(context, 'elemMatch', path), path, depth);

	return filter === match.filter ? match : { filter, kind: 'filter' };
}

/**
 * `clause` parsed where it lands: in a filter object `depth` levels down, below `site.base`, read by `options`' schema
 * and variables, from a copy, as a parse reads one. A deferred clause it holds, where it is or in an `$and` arm, stays
 * deferred: its key read in its place, its value checked as plain data, as a parse defers one; anywhere else, refused.
 */
function parsedAt(clause: FilterClause, site: ClauseSite, depth: number, options: TreeOptions): FilterClause {
	// A deferred clause handed back where deferral doesn't reach is refused.
	const isDeferring = holdsDeferred(clause, { isReached: true });
	const raw = rawOf(isDeferring ? withKeysOnly(clause) : clause);
	const prefix = site.base ? site.base.segments.filter(segment => !isPositionalSegment(segment)).map(segment => segment.text) : [];

	if (isDeferring) assertDepth(rawOf(clause), clauseKey(clause), 'filter', depth - 1);

	// What it reads is a copy: the tree's values are its own.
	const [parsed] = parseFilterTree(copyChecked(raw, clauseKey(clause), 'filter', depth - 1), { at: site.base?.raw ?? '', grammar: 'filter', prefix, resolve: options.resolve, variables: variablesInScope(options.variables) }).clauses;

	return isDeferring ? restoreDeferred(parsed!, clause) : parsed!;
}

/** `options` as {@link deferredParts} reads them, refused where they aren't its: a caller's mistake, a `TypeError`. */
function partsOptions(options: unknown): Required<DeferredPartsOptions> {
	if (options === null || typeof options !== 'object' || Array.isArray(options)) throw new TypeError(`deferredParts: expected options as an object, got ${kindOf(options)}`);

	const { merge = 'and', order = 'depth' } = options as Record<string, unknown>;

	if (merge !== 'and' && merge !== 'firstPlain') throw new TypeError(`deferredParts: expected a merge of 'and' or 'firstPlain', got ${kindOf(merge)}`);
	if (order !== 'breadth' && order !== 'depth') throw new TypeError(`deferredParts: expected an order of 'depth' or 'breadth', got ${kindOf(order)}`);

	return { merge, order };
}

/** `clause` as the one-key filter it writes. */
function rawOf(clause: FilterClause): Plain {
	const raw: Plain = {};

	defineField(raw, clauseKey(clause), serializeClause(clause));

	return raw;
}

/**
 * `filter` with each field clause at a path `match` matches replaced by what `replace` returns for it: a clause, a list
 * of them, or `null` to drop it (`undefined`, the clause itself, or a list of only it keeps it). Through logical arms
 * and element filters, each clause read with its site: its path from the root, and the operators and element filters
 * above it. Each clause returned is parsed where it lands, as the tree was read. Dropping the last clause of an arm
 * drops the arm from `$and`, and the whole `$or` (an empty arm matches every row); a `$nor` arm left empty would match
 * no row, which is refused (`TransformRefused`). An arm left holding only `$and`s and `$or`s of such arms is emptied
 * too; one it takes nothing from stays as it was, `{}` included.
 *
 * `{ and: filters }` ANDs `filters` into the object holding the clause, in its place: the object then matches what it
 * matched without the clause, and each of `filters`. Each goes whole as an arm of the object's `$and`: appended to the
 * one it holds, or, where it holds none, one put where the first such clause sat; so no key of theirs meets one of the
 * object's, or another's. Each must be a filter tree a parse or transform made. An empty filter adds nothing to the
 * AND, and is dropped: with none left, the clause drops as by `null`, and an arm it leaves empty is dropped or refused
 * as above. The arms are parsed where they land, as a clause returned is.
 *
 * The clause and site `replace` is handed are the tree's own, by identity, read-only: editing them is unsupported.
 */
export function replaceClauses<TFilter extends FilterTree>(filter: TFilter, match: PathMatch, replace: (clause: FieldClause, site: ClauseSite) => AndedFilters | FilterClause | null | readonly FilterClause[] | undefined): TFilter {
	assertTree('replaceClauses', filter, 'filter');

	const options = optionsOf(filter);
	const next = walkFilter(filter, {
		emptiedOr: 'drop',
		visit: (clause, site, depth) => {
			if (clause.kind !== 'field' || !matches(match, site.path!)) return undefined;

			const replaced = replace(clause, site);

			if (replaced === undefined || replaced === clause) return undefined;
			if (replaced !== null) assertReplacement(replaced);
			if (replaced !== null && isAnded(replaced)) return asCaller('replaceClauses', () => andedAt(replaced, site, depth, options));

			const list: readonly FilterClause[] = replaced === null ? [] : Array.isArray(replaced) ? replaced as readonly FilterClause[] : [replaced as FilterClause];

			if (list.length === 1 && list[0] === clause) return undefined;

			return asCaller('replaceClauses', () => list.map(each => (each === clause ? each : parsedAt(each, site, depth, options))));
		}
	}, RootContext, undefined, rootDepth(options));

	if (next !== filter) assertQueryPlan(next);

	return finish(next, filter);
}

/** `parsed`, the clause read with each deferred clause of `given` as its key alone, with those deferred clauses back in place. */
function restoreDeferred(parsed: FilterClause, given: FilterClause): FilterClause {
	if (given.kind === 'deferred') {
		const path = parsePath(given.path.raw, 'filter');

		if (!path.raw.startsWith(`${given.prefix.raw}.`)) throw new ClauseError('InvalidClause', path.raw, `The deferred clause at '${path.raw}' doesn't lie below its prefix '${given.prefix.raw}'`);
		assertFilterPathLength(path, 0, path.raw);

		return { kind: 'deferred', path, prefix: given.prefix, value: copyChecked(given.value, path.raw, 'filter') };
	}
	if (given.kind !== 'logical' || parsed.kind !== 'logical' || !holdsDeferred(given)) return parsed;

	const arms = parsed.arms.map((arm, index) => {
		const clauses = given.arms[index]!.clauses;

		// Two clauses of one key in an arm write one: no parse reads both.
		if (clauses.length !== arm.clauses.length) throw new ClauseError('PathConflict', given.op, 'An arm of the clause names one key twice');

		return { ...arm, clauses: arm.clauses.map((inner, at) => restoreDeferred(inner, clauses[at]!)) };
	});

	return { arms, kind: 'logical', op: parsed.op };
}

function rootDepth(options: TreeOptions): number {
	return 1 + (options.outerDepth ?? 0);
}

/**
 * `filter` split in two, `matched` holding the clauses `predicate` claims and `rest` the others, so that `matched` and
 * `rest` together match what `filter` matched. Only a clause every row must satisfy can move: one at the filter's top
 * or in an arm of a `$and` (an emptied arm is dropped), or with `through: 'top'` at the top alone. An `$or` or `$nor`
 * holding a claimed clause stays whole in `rest`, and is listed in `held`. Nothing claimed: `rest` is `filter` itself,
 * `matched` empty. Two claimed clauses on one key go in arms of one `$and`, two levels down, which is refused where it
 * would nest past a filter's depth. Deferred clauses claimed are handed over by {@link deferredParts} of `matched`.
 *
 * The clauses `predicate` is handed, and those in `held`, are the tree's own, by identity, read-only: editing them is unsupported.
 */
export function split<TSchema>(filter: FilterTree<TSchema>, predicate: (clause: FilterClause, site: ClauseSite) => boolean, options: SplitOptions = {}): FilterSplit<TSchema> {
	assertTree('split', filter, 'filter');

	const claimed: FilterClause[] = [];
	const held: FilterClause[] = [];
	const rest = splitTree(filter, predicate, RootContext, claimed, held, options.through ?? 'and');
	let matched: FilterTree<TSchema> = { clauses: claimed, kind: 'filter' };

	if (new Set(claimed.map(clauseKey)).size < claimed.length) {
		const depth = rootDepth(optionsOf(filter)) + 2;

		for (const clause of claimed) assertDepthAt(clause, depth);
		matched = { clauses: [{ arms: claimed.map(clause => ({ clauses: [clause], kind: 'filter' })), kind: 'logical', op: '$and' }], kind: 'filter' };
	}

	// Clauses only move out of $and arms, where the planner reads them as at the top: no rule of its can break.
	return { held, matched: kept(matched, filter), rest: finish(rest, filter) };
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
 * `filter` with each clause `walk.visit` returns clauses for put in its place (none drops it), through logical arms and
 * element filters, each read with the depth of the filter object it sits in. An arm the walk emptied (took a clause
 * from, leaving it matching every row: no clause, or only `$and`s and `$or`s of such arms) is dropped from `$and`;
 * it matches every row in `$or`, so the `$or` is dropped or refused as `walk` says; in `$nor` it would match none,
 * which is refused. An arm the walk took nothing from stays as it was, `{}` too. An element filter left empty stays, as `{}`. Arms `walk.visit` returns to AND in go to the
 * object's `$and`, after its own arms; where it holds none, in one where the first clause they replace sat.
 */
function walkFilter<TFilter extends FilterTree>(filter: TFilter, walk: Walk, context: Context, base: FieldPath | undefined, depth: number): TFilter {
	let isChanged = false;
	const clauses: FilterClause[] = [];
	const anded: FilterTree[] = [];
	let andedFrom: number | undefined;

	for (const clause of filter.clauses) {
		const site: ClauseSite = { context, ...(base && { base }), ...(hasPath(clause) && { path: joinFieldPaths(base, clause.path) }) };
		const replaced = walk.visit(clause, site, depth);

		if (replaced) {
			isChanged = true;
			if (isAnded(replaced)) {
				andedFrom ??= clauses.length;
				anded.push(...replaced.and);
			} else {
				clauses.push(...replaced);
			}
			continue;
		}

		const inner = walkInner(clause, walk, context, base, depth);

		if (inner !== clause) isChanged = true;
		if (inner) clauses.push(inner);
	}

	if (!isChanged) return filter;
	if (anded.length > 0) {
		const at = clauses.findIndex(clause => clause.kind === 'logical' && clause.op === '$and');

		if (at === -1) clauses.splice(andedFrom!, 0, { arms: anded, kind: 'logical', op: '$and' });
		else clauses[at] = { arms: [...(clauses[at] as Extract<FilterClause, { kind: 'logical' }>).arms, ...anded], kind: 'logical', op: '$and' };
	}

	const next = { ...filter, clauses } as TFilter;

	assertDistinct(next);

	return next;
}

/** `clause`, sitting `depth` levels down, with what it holds walked; `undefined` when it drops out. */
function walkInner(clause: FilterClause, walk: Walk, context: Context, base: FieldPath | undefined, depth: number): FilterClause | undefined {
	if (clause.kind === 'field') {
		const condition = mapCondition(clause.condition, joinFieldPaths(base, clause.path), walk, context, depth + 1);

		return condition === clause.condition ? clause : { ...clause, condition };
	}
	if (clause.kind !== 'logical') return clause;

	const step = clause.op === '$and' ? 'and' : clause.op === '$or' ? 'or' : 'nor';
	// The list, then each arm's object.
	const arms = mapList(clause.arms, arm => walkFilter(arm, walk, within(context, step, base), base, depth + 2));

	if (arms === clause.arms) return clause;

	// Emptied: an arm the walk took a clause from that now matches every row. One it took nothing from stays as it was, `{}` too.
	const isEmptied = arms.map((arm, index) => arm !== clause.arms[index] && isVacuous(arm));

	if (isEmptied.includes(true)) {
		if (clause.op === '$nor') throw new ClauseError('TransformRefused', clause.op, 'A $nor arm left with no clause would match no row');
		if (clause.op === '$or' && walk.emptiedOr === 'refuse') throw new ClauseError('TransformRefused', clause.op, 'An $or arm left with no clause would match every row, widening the filter');
		if (clause.op === '$or') return undefined;
	}

	const left = arms.filter((_, index) => !isEmptied[index]);

	return left.length === 0 ? undefined : { arms: left, kind: 'logical', op: clause.op };
}

/** `clause` with each deferred clause it holds as a field clause on its key alone: what a parse checks of one. */
function withKeysOnly(clause: FilterClause): FilterClause {
	if (clause.kind === 'deferred') return { condition: { kind: 'equals', value: null }, kind: 'field', path: clause.path };
	if (clause.kind !== 'logical') return clause;

	return { arms: clause.arms.map(arm => ({ ...arm, clauses: arm.clauses.map(withKeysOnly) })), kind: 'logical', op: clause.op };
}

function withMatch<TItem extends { readonly match: ElementMatchNode }>(item: TItem, match: ElementMatchNode): TItem {
	return match === item.match ? item : { ...item, match };
}

/** `filter` without the clauses of the top-level operators `ops`; see `withoutOperator`. */
export function withoutFilterOperator<TFilter extends FilterTree>(filter: TFilter, ops: ReadonlySet<string>): TFilter {
	const next = walkFilter(filter, {
		emptiedOr: 'refuse',
		visit: clause => ((clause.kind === 'expr' || clause.kind === 'operator') && ops.has(clauseKey(clause)) ? [] : undefined)
	}, RootContext, undefined, rootDepth(optionsOf(filter)));

	return finish(next, filter);
}
