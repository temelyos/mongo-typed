import type { ConditionNode, FilterClause, FilterTree } from './nodes.js';

import { Context, RootContext, within } from '../context.js';
import { readsWithObjects } from '../expression/reads.js';
import { matches, PathMatch } from '../matcher.js';
import { FieldPath, joinFieldPaths, parsePath } from '../path.js';
import { assertTree } from '../shared/brand.js';
import { valuesAt } from '../values-at.js';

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
 * The paths a match of `filter` reads: each path it names, what its `$expr` reads, and the whole row for an opaque clause.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function filterReads(filter: FilterTree): FilterReads {
	assertTree('filterReads', filter, 'filter');

	const found: FilterReads = { isByName: false, isRebound: false, isUncheckable: false, isWholeRow: false, opaque: [], paths: [] };
	const seen = new Set<string>();
	const add = (path: FieldPath) => {
		if (seen.has(path.raw)) return;
		seen.add(path.raw);
		found.paths.push(path);
		if (path.raw === '') found.isWholeRow = true;
	};

	walkClauses(filter, 'all', RootContext, undefined, (clause, base) => {
		if (clause.kind === 'field') {
			add(joinFieldPaths(base, clause.path));
		} else if (clause.kind === 'expr') {
			const read = readsWithObjects(clause.expression);

			for (const path of read.paths) add(path === '' ? rowPath : parsePath(path, 'expression'));
			if (read.isUncheckable) found.isUncheckable = true;
			if (read.isByName) found.isByName = true;
			if (read.isRebound) found.isRebound = true;
		} else if (clause.kind === 'operator' && clause.op !== '$comment' && clause.op !== '$sampleRate') {
			found.opaque.push(clause);
			add(rowPath);
		} else if (clause.kind === 'deferred') {
			// Unread, it may read anything at or below its path.
			found.opaque.push(clause);
			add(joinFieldPaths(base, clause.path));
		}
	});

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
