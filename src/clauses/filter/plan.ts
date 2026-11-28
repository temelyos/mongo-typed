import type { ConditionNode, FilterTree } from './nodes.js';

import { ClauseError } from '../errors.js';

/** Where a `$near`, `$nearSphere` or `$text` sits: under which logical operators. */
interface Placement {
	op: '$near' | '$nearSphere' | '$text',
	under: readonly ('$elemMatch' | '$nor' | '$not' | '$or')[]
}

const nearOps = new Set(['$near', '$nearSphere']);

/**
 * Refuses `filter` where mongod's planner refuses it, whatever the indexes: more than one `$near`/`$nearSphere`, one
 * under `$or`, `$nor`, `$not` or `$elemMatch`, more than one `$text`, one under `$nor`, and `$text` beside `$near`.
 * With `textUnderOr`, `$text` under `$or` too, which mongod serves only when every other arm is indexed: knowing
 * nothing of the indexes, that refuses some `$or`s mongod serves. A `$and` or `$or` of one arm is that arm, as mongod
 * reads it.
 */
export function assertQueryPlan(filter: FilterTree, options: { textUnderOr?: boolean } = {}): void {
	const found: Placement[] = [];

	collect(filter, [], found);

	const near = found.filter(({ op }) => nearOps.has(op));
	const text = found.filter(({ op }) => op === '$text');

	if (near.length > 1) throw new ClauseError('InvalidClause', '', 'Too many geoNear expressions');
	if (near.some(({ under }) => under.length > 0)) throw new ClauseError('InvalidClause', '', 'geo $near must be top-level expr');
	if (text.length > 1) throw new ClauseError('InvalidClause', '', 'Too many text expressions');
	if (text.some(({ under }) => under.includes('$nor'))) throw new ClauseError('InvalidClause', '', 'text expression not allowed in nor');
	if (text.length > 0 && near.length > 0) throw new ClauseError('InvalidClause', '', 'text and geoNear not allowed in same query');
	if (options.textUnderOr && text.some(({ under }) => under.includes('$or'))) {
		throw new ClauseError('InvalidClause', '', '$text under $or is served only where every other arm of the $or is indexed');
	}
}

function collect(filter: FilterTree, under: Placement['under'], found: Placement[]): void {
	for (const clause of filter.clauses) {
		if (clause.kind === 'logical') {
			const { op } = clause;
			const below = op === '$and' || (op === '$or' && clause.arms.length === 1) ? under : [...under, op];

			for (const arm of clause.arms) collect(arm, below, found);
		} else if (clause.kind === 'operator' && clause.op === '$text') {
			found.push({ op: '$text', under });
		} else if (clause.kind === 'field') {
			collectCondition(clause.condition, under, found);
		}
	}
}

function collectCondition(condition: ConditionNode, under: Placement['under'], found: Placement[]): void {
	if (condition.kind === 'equals') return;

	for (const node of condition.ops) {
		if (node.op === '$near' || node.op === '$nearSphere') found.push({ op: node.op, under });
		if (node.op === '$not') collectCondition(node.condition, [...under, '$not'], found);

		const matches = node.op === '$elemMatch' ? [node.match] : node.op === '$all' ? node.items.flatMap(item => (item.kind === 'elemMatch' ? [item.match] : [])) : [];

		for (const match of matches) {
			if (match.kind === 'filter') collect(match.filter, [...under, '$elemMatch'], found);
			else collectCondition(match.condition, [...under, '$elemMatch'], found);
		}
	}
}
