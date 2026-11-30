import type { ArrayFilterNode } from '../update/nodes.js';
import type { ConditionNode, DeferredNode, FilterClause, FilterTree } from './nodes.js';

import { Context, RootContext, within } from '../context.js';
import { readsWithObjects } from '../expression/reads.js';
import { matches, PathMatch } from '../matcher.js';
import { FieldPath, joinFieldPaths, parsePath } from '../path.js';
import { assertTree, grammarOf } from '../shared/brand.js';
import { valuesAt } from '../values-at.js';

/**
 * A clause of a filter where it sits, as {@link filterClauses} meets it; `kind` is its clause's, so a `switch` on it
 * narrows `clause` and `path` together.
 */
export type ClauseAt =
	| (ClauseAtOf<'deferred'> & { readonly path: FieldPath })
	| ClauseAtOf<'expr'>
	| (ClauseAtOf<'field'> & { readonly path: FieldPath })
	| ClauseAtOf<'logical'>
	| ClauseAtOf<'operator'>;

interface ClauseAtOf<TKind extends FilterClause['kind']> {
	/** The array path the element filter (`$elemMatch`) it sits in is read below; none outside one. */
	readonly base?: FieldPath,
	readonly clause: TKind extends 'deferred' ? DeferredNode : Extract<FilterClause, { kind: TKind }>,
	readonly context: Context,
	readonly kind: TKind
}

/** A value a filter compares a field with. */
export interface Comparison {
	/** For a value found inside one compared whole (`expand`), the path that whole value is compared at. */
	compared?: FieldPath,
	context: Context,
	/** `$eq` for a value given bare; each item of `$in`, `$nin` and `$all` is its own. */
	op: '$all' | '$eq' | '$gt' | '$gte' | '$in' | '$lt' | '$lte' | '$ne' | '$nin',
	path: FieldPath,
	value: unknown
}

/**
 * What a condition leaf asks of its field's value: `presence` (`$exists`, `$type`), a `value` it equals or is
 * ordered against, a `pattern` it fits (`$regex`, a regex given bare, `$not` of one, `$mod`, `$bits*`, `$size`), or
 * something `opaque` to judge (geospatial operators).
 */
export type ConditionClass = 'opaque' | 'pattern' | 'presence' | 'value';

/** One operator of a condition, with what it asks of the field. */
export interface ConditionLeaf {
	class: ConditionClass,
	context: Context,
	/** `$eq` for a value given bare. */
	op: string,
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
export interface FilterReads {
	/** Whether an `$expr` reads a field by a name it holds as data (`$getField` and its kin, a script); see `reads`. */
	isByName: boolean,
	/** Whether an `$expr` rebinds a system variable; see `reads`. */
	isRebound: boolean,
	/** Whether an `$expr` may read a field it names only when it runs: the summary; see `reads`. */
	isUncheckable: boolean,
	/** Whether a match reads the whole row. */
	isWholeRow: boolean,
	/** The clauses that read the row in ways no path names (`$where`, `$text`, `$jsonSchema`), and deferred ones, at their paths. */
	opaque: FilterClause[],
	/** Each path a match reads; an empty one (`raw: ''`) for the whole row. */
	paths: FieldPath[]
}

const leafClasses: Readonly<Record<string, ConditionClass>> = {
	$bitsAllClear: 'pattern',
	$bitsAllSet: 'pattern',
	$bitsAnyClear: 'pattern',
	$bitsAnySet: 'pattern',
	$exists: 'presence',
	$geoIntersects: 'opaque',
	$geoWithin: 'opaque',
	$maxDistance: 'opaque',
	$minDistance: 'opaque',
	$mod: 'pattern',
	$near: 'opaque',
	$nearSphere: 'opaque',
	$options: 'pattern',
	$regex: 'pattern',
	$size: 'pattern',
	$type: 'presence'
};

const rowPath: FieldPath = { field: '', raw: '', segments: [] };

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

/**
 * The values `filter` compares each matched path with, through `$not` and `$elemMatch`; every path without `match`.
 * With `expand`, a value compared whole also gives the values inside it at the paths `expand` matches, so an equality
 * on `token` is reported at `token.ciphertext`.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function comparisons(filter: FilterTree, match?: PathMatch, options: { expand?: PathMatch } = {}): Comparison[] {
	assertTree('comparisons', filter, 'filter');

	const found: Comparison[] = [];

	walkFields(filter, 'all', (path, condition, context) => {
		const each: Comparison[] = [];

		collectComparisons(path, condition, context, each);

		for (const comparison of each) {
			if (!match || matches(match, comparison.path)) found.push(comparison);

			if (options.expand) {
				for (const inside of valuesAt(comparison.value, comparison.path, options.expand)) {
					if (inside.path !== comparison.path) found.push({ ...comparison, compared: comparison.path, path: inside.path, value: inside.value });
				}
			}
		}
	});

	return found;
}

/**
 * Every operator leaf of `filter`'s conditions at a path `match` matches (every path without it), with its class; see {@link ConditionClass}.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function conditionLeaves(filter: FilterTree, match?: PathMatch): ConditionLeaf[] {
	assertTree('conditionLeaves', filter, 'filter');

	const found: ConditionLeaf[] = [];
	const visit = (path: FieldPath, condition: ConditionNode, context: Context): void => {
		if (condition.kind === 'equals') {
			found.push({ class: condition.value instanceof RegExp ? 'pattern' : 'value', context, op: '$eq', path, value: condition.value });
			return;
		}

		for (const node of condition.ops) {
			switch (node.op) {
				case '$all':
					for (const item of node.items) {
						if (item.kind === 'value') found.push({ class: 'value', context, op: '$all', path, value: item.value });
						else if (item.match.kind === 'condition') visit(path, item.match.condition, within(context, 'elemMatch', path));
					}
					break;
				case '$elemMatch':
					if (node.match.kind === 'condition') visit(path, node.match.condition, within(context, 'elemMatch', path));
					break;
				case '$in':
				case '$nin':
					for (const value of node.values) found.push({ class: value instanceof RegExp ? 'pattern' : 'value', context, op: node.op, path, value });
					break;
				case '$not':
					if (node.condition.kind === 'equals') found.push({ class: 'pattern', context: within(context, 'not'), op: '$not', path, value: node.condition.value });
					else visit(path, node.condition, within(context, 'not'));
					break;
				default:
					found.push({ class: leafClasses[node.op] ?? 'value', context, op: node.op, path, value: node.value });
			}
		}
	};

	walkFields(filter, 'all', (path, condition, context) => {
		if (!match || matches(match, path)) visit(path, condition, context);
	});

	return found;
}

/**
 * Every path `filter` names, with its condition and logical context, in order: through `$and`, `$or` and `$nor`
 * (only `$and` when `through` is `'and'`), `$not` and `$elemMatch`, also inside `$all`. The keys of a value compared
 * whole are its value, not paths.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function fieldConditions(filter: FilterTree, options: { through?: 'all' | 'and' } = {}): FieldCondition[] {
	assertTree('fieldConditions', filter, 'filter');

	const found: FieldCondition[] = [];

	walkFields(filter, options.through ?? 'all', (path, condition, context) => found.push({ condition, context, path }));

	return found;
}

/**
 * Every clause of `filter` where it sits, in the filter's key order, each before what it holds: a logical clause before
 * its arms' clauses, a field clause before the clauses of the element filters (`$elemMatch`, also inside `$all` and
 * `$not`) its condition holds, read below its path (`base`). `$expr`, opaque (`$where`, `$text`, `$jsonSchema`,
 * `$comment`, `$sampleRate`) and deferred clauses take their place among the fields, so a caller judging clauses in
 * order needs one walk. A field or deferred clause comes with its path from the filter's root; the field entries are
 * `fieldConditions`', in its order. With `through: 'and'`, the arms of `$or` and `$nor` are passed over: the clause is
 * listed, not what it holds. An array filter (`parseArrayFilters`', a parsed update's) is walked as its filter, its
 * paths starting with its identifier.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function filterClauses(filter: ArrayFilterNode | FilterTree, options: { through?: 'all' | 'and' } = {}): ClauseAt[] {
	assertTree('filterClauses', filter, 'filter', 'array filter');

	const found: ClauseAt[] = [];

	walkClauses(filterOf(filter), options.through ?? 'all', RootContext, undefined, (clause, base, context) => {
		const site = { ...(base && { base }), clause, context, kind: clause.kind };

		found.push((clause.kind === 'field' || clause.kind === 'deferred' ? { ...site, path: joinFieldPaths(base, clause.path) } : site) as ClauseAt);
	});

	return found;
}

/** The filter `tree` reads by: itself, or an array filter's. */
function filterOf(tree: ArrayFilterNode | FilterTree): FilterTree {
	return grammarOf(tree) === 'array filter' ? (tree as ArrayFilterNode).filter : tree as FilterTree;
}

/**
 * The paths a match of `filter` reads: each path it names, what its `$expr` reads, and the whole row for an opaque
 * clause. Given `clause`, a clause of `filter` at any depth (one `filterClauses` lists), only what that clause reads,
 * with what it holds (a logical clause's arms, a field's element filters): an `$expr`'s reads, without parsing it
 * alone. A clause `filter` doesn't hold, by identity, is a `TypeError`; finding it is a walk of `filter`. An array
 * filter is read as its filter.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function filterReads(filter: ArrayFilterNode | FilterTree, clause?: FilterClause): FilterReads {
	assertTree('filterReads', filter, 'filter', 'array filter');

	const found: FilterReads = { isByName: false, isRebound: false, isUncheckable: false, isWholeRow: false, opaque: [], paths: [] };
	const seen = new Set<string>();
	const add = (path: FieldPath) => {
		if (seen.has(path.raw)) return;
		seen.add(path.raw);
		found.paths.push(path);
		if (path.raw === '') found.isWholeRow = true;
	};
	const read = (each: FilterClause, base: FieldPath | undefined): void => {
		if (each.kind === 'field') {
			add(joinFieldPaths(base, each.path));
		} else if (each.kind === 'expr') {
			const reads = readsWithObjects(each.expression);

			for (const path of reads.paths) add(path === '' ? rowPath : parsePath(path, 'expression'));
			if (reads.isUncheckable) found.isUncheckable = true;
			if (reads.isByName) found.isByName = true;
			if (reads.isRebound) found.isRebound = true;
		} else if (each.kind === 'operator' && each.op !== '$comment' && each.op !== '$sampleRate') {
			found.opaque.push(each);
			add(rowPath);
		} else if (each.kind === 'deferred') {
			// Unread, it may read anything at or below its path.
			found.opaque.push(each);
			add(joinFieldPaths(base, each.path));
		}
	};

	if (clause === undefined) {
		walkClauses(filterOf(filter), 'all', RootContext, undefined, read);

		return found;
	}

	const places: [FieldPath | undefined, Context][] = [];

	walkClauses(filterOf(filter), 'all', RootContext, undefined, (each, base, context) => {
		if (each === clause) places.push([base, context]);
	});

	if (places.length === 0) throw new TypeError('filterReads: expected a clause of the filter, got one it doesn\'t hold');

	// Read at each place it sits: a transform may share a node.
	for (const [base, context] of places) {
		read(clause, base);
		walkWithin(clause, 'all', context, base, read);
	}

	return found;
}

/**
 * The clauses no path names what they read of: `$where`, `$text`, `$jsonSchema`, an `$expr` whose reads can't be
 * known, and a deferred clause, which reads at or below its path what a later parse will tell.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function opaqueNodes(filter: FilterTree): FilterClause[] {
	assertTree('opaqueNodes', filter, 'filter');

	const found: FilterClause[] = [];

	walkClauses(filter, 'all', RootContext, undefined, (clause) => {
		if (clause.kind === 'operator' && clause.op !== '$comment' && clause.op !== '$sampleRate') found.push(clause);
		if (clause.kind === 'expr' && readsWithObjects(clause.expression).isUncheckable) found.push(clause);
		if (clause.kind === 'deferred') found.push(clause);
	});

	return found;
}

/** Visits each clause of `filter`, through logical arms and element filters, with the element base it is read below. */
export function walkClauses(filter: FilterTree, through: 'all' | 'and', context: Context, base: FieldPath | undefined, visit: (clause: FilterClause, base: FieldPath | undefined, context: Context) => void): void {
	for (const clause of filter.clauses) {
		visit(clause, base, context);
		walkWithin(clause, through, context, base, visit);
	}
}

function walkConditionFilters(condition: ConditionNode, path: FieldPath, through: 'all' | 'and', context: Context, visit: (clause: FilterClause, base: FieldPath | undefined, context: Context) => void): void {
	if (condition.kind === 'equals') return;

	for (const node of condition.ops) {
		const found = node.op === '$elemMatch' ? [node.match] : node.op === '$all' ? node.items.flatMap(item => (item.kind === 'elemMatch' ? [item.match] : [])) : [];

		for (const match of found) {
			if (match.kind === 'filter') walkClauses(match.filter, through, within(context, 'elemMatch', path), path, visit);
			else walkConditionFilters(match.condition, path, through, within(context, 'elemMatch', path), visit);
		}

		if (node.op === '$not') walkConditionFilters(node.condition, path, through, within(context, 'not'), visit);
	}
}

function walkFields(filter: FilterTree, through: 'all' | 'and', visit: (path: FieldPath, condition: ConditionNode, context: Context) => void): void {
	walkClauses(filter, through, RootContext, undefined, (clause, base, context) => {
		if (clause.kind === 'field') visit(joinFieldPaths(base, clause.path), clause.condition, context);
	});
}

/** Visits each clause `clause` holds, its arms' and its element filters', below it: not `clause` itself. */
function walkWithin(clause: FilterClause, through: 'all' | 'and', context: Context, base: FieldPath | undefined, visit: (clause: FilterClause, base: FieldPath | undefined, context: Context) => void): void {
	if (clause.kind === 'logical') {
		if (through === 'and' && clause.op !== '$and') return;

		const step = clause.op === '$and' ? 'and' : clause.op === '$or' ? 'or' : 'nor';

		for (const arm of clause.arms) walkClauses(arm, through, within(context, step), base, visit);
	} else if (clause.kind === 'field') {
		walkConditionFilters(clause.condition, joinFieldPaths(base, clause.path), through, context, visit);
	}
}
