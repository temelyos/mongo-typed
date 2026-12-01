import type { FilterTree } from './nodes.js';

import { ClauseError } from '../errors.js';
import { optionsOf } from '../shared/raw.js';
import { MAX_DEPTH } from '../shared/walk.js';
import { filterHeight } from './height.js';
import { assertQueryPlan } from './plan.js';

/**
 * `filters` folded into one that matches what each matches: an empty one drops out, a lone one comes back as it is,
 * otherwise `{ $and: [...] }` with each whole, so no key of one can clobber another's. Refuses a fold mongod would
 * refuse: two `$near`s, two `$text`s, or `$text` beside `$near`, and one nesting past a filter's depth, each filter
 * two levels further down.
 */
export function andFilters<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	const kept = filters.filter(filter => filter.clauses.length > 0);

	if (kept.length === 0) return filters[0] ?? { clauses: [], kind: 'filter' };
	if (kept.length === 1) return kept[0]!;

	assertArmDepth(kept);

	const folded: FilterTree<TSchema> = { clauses: [{ arms: kept, kind: 'logical', op: '$and' }], kind: 'filter' };

	assertQueryPlan(folded);

	return folded;
}

/**
 * Refuses `filters` where, each an arm of a logical operator two levels down, one would nest past a filter's depth:
 * each counted as deep as the fold sits, the deepest of theirs, so no arm passes here and fails on a parse of the fold.
 * Each arm's height is read from its tree, never written out.
 */
function assertArmDepth(filters: readonly FilterTree[]): void {
	const outer = Math.max(0, ...filters.map(filter => optionsOf(filter).outerDepth ?? 0));

	for (const filter of filters) {
		if (outer + 2 + filterHeight(filter) > MAX_DEPTH.filter) throw new ClauseError('NestingDepth', '', `The clause nests more than ${MAX_DEPTH.filter} levels deep`);
	}
}

/**
 * `filters` folded into one that matches what any matches: a lone one comes back as it is, one matching everything
 * (empty) makes the fold match everything, otherwise `{ $or: [...] }`. Refuses a fold mongod would refuse or might:
 * `$near` under `$or`, and `$text` under `$or`, which mongod serves only where every other arm is indexed; knowing
 * nothing of the indexes, or() refuses it whether they are or not.
 */
export function orFilters<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	if (filters.length === 0) throw new ClauseError('InvalidClause', '', 'or() needs at least one filter');

	const empty = filters.find(filter => filter.clauses.length === 0);

	if (empty) return empty;
	if (filters.length === 1) return filters[0]!;

	assertArmDepth(filters);

	const folded: FilterTree<TSchema> = { clauses: [{ arms: filters, kind: 'logical', op: '$or' }], kind: 'filter' };

	assertQueryPlan(folded, { textUnderOr: true });

	return folded;
}
