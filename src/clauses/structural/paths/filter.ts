/** `mapPaths` for a filter: its fields, through logical arms and element filters, its deferred keys and `$expr`'s reads. */
import type { ConditionNode, ElementMatchNode, FilterClause, FilterTree } from '../../filter/nodes.js';
import type { Mapping, Space } from './shared.js';

import { assertFilterPathLength } from '../../filter/parse.js';
import { FieldPath, joinFieldPaths, parsePath } from '../../path.js';
import { isPlainObject } from '../../shared/objects.js';
import { mapList } from '../../shared/walk.js';
import { mapExpressionPaths } from '../expressions.js';
import { assertDistinct } from '../filters.js';
import { gatherReads, referenceTranslate, refused, rootTranslate, texts } from './shared.js';

/** Whether `value` holds an object, whose keys name fields a move can't rewrite. */
function holdsObject(value: unknown): boolean {
	return isPlainObject(value) || (Array.isArray(value) && value.some(holdsObject));
}

/** Whether `condition` compares its field with a value holding an object: it reads the field whole, its shape and all. */
function comparesObject(condition: ConditionNode): boolean {
	if (condition.kind === 'equals') return holdsObject(condition.value);

	return condition.ops.some(node => ('value' in node && holdsObject(node.value)) || ('values' in node && node.values.some(holdsObject)) || (node.op === '$all' && node.items.some(item => item.kind === 'value' && holdsObject(item.value))) || (node.op === '$not' && comparesObject(node.condition)));
}

function mapCondition(condition: ConditionNode, space: Space, from: FieldPath | undefined, to: FieldPath | undefined, mapping: Mapping): ConditionNode {
	if (condition.kind === 'equals') return condition;

	const ops = mapList(condition.ops, (node) => {
		switch (node.op) {
			case '$all': {
				const items = mapList(node.items, (item) => {
					if (item.kind !== 'elemMatch') return item;

					const match = mapElementMatch(item.match, space, from, to, mapping);

					return match === item.match ? item : { kind: 'elemMatch' as const, match };
				});

				return items === node.items ? node : { items, op: '$all' as const };
			}
			case '$elemMatch': {
				const match = mapElementMatch(node.match, space, from, to, mapping);

				return match === node.match ? node : { match, op: '$elemMatch' as const };
			}
			case '$not': {
				const inner = mapCondition(node.condition, space, from, to, mapping);

				return inner === node.condition ? node : { condition: inner, op: '$not' as const };
			}
			default: return node;
		}
	});

	return ops === condition.ops ? condition : { kind: 'operators', ops };
}

/** A deferred clause's key moved whole, read without a schema (it isn't the filter's), its prefix moved alike. */
function mapDeferred(clause: Extract<FilterClause, { kind: 'deferred' }>, mapping: Mapping): FilterClause {
	const path = rootTranslate(mapping, 'field', 'filter', false)(clause.path) ?? clause.path;
	const prefix = rootTranslate(mapping, 'field', 'filter')(clause.prefix) ?? clause.prefix;

	if (path === clause.path && prefix === clause.prefix) return clause;
	if (!path.raw.startsWith(`${prefix.raw}.`)) throw refused(path.raw, `The deferred clause at '${path.raw}' would leave its prefix '${prefix.raw}'`);
	assertFilterPathLength(path, 0, path.raw);

	return { kind: 'deferred', path, prefix, value: clause.value };
}

export function mapElementMatch(match: ElementMatchNode, space: Space, from: FieldPath | undefined, to: FieldPath | undefined, mapping: Mapping): ElementMatchNode {
	if (match.kind === 'condition') {
		const condition = mapCondition(match.condition, space, from, to, mapping);

		return condition === match.condition ? match : { condition, kind: 'condition' };
	}

	const filter = mapFilter(match.filter, space, from, to, mapping);

	return filter === match.filter ? match : { filter, kind: 'filter' };
}

/**
 * `filter`'s paths, read below `from` in `space`, moved: each one's path from the space's root given to `space`, the new
 * one put back below `to`, where the filter now sits. Refused where it would leave `to`, or two clauses would share a key.
 */
export function mapFilter<TFilter extends FilterTree>(filter: TFilter, space: Space, from: FieldPath | undefined, to: FieldPath | undefined, mapping: Mapping): TFilter {
	const clauses = mapList(filter.clauses, (clause): FilterClause => {
		switch (clause.kind) {
			case 'deferred': return mapDeferred(clause, mapping);
			case 'expr': {
				gatherReads(clause.expression, mapping);

				const expression = mapExpressionPaths(clause.expression, referenceTranslate(mapping));

				return expression === clause.expression ? clause : { expression, kind: 'expr' };
			}
			case 'field': {
				const whole = joinFieldPaths(from, clause.path);
				const moved = space.translate(whole);
				let path = clause.path;

				if (space.isRow && comparesObject(clause.condition)) mapping.reads.whole.push(whole.raw);
				if (moved) {
					if (to && !moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);
					path = to ? space.read(moved.raw.slice(to.raw.length + 1), to) : moved;
					assertFilterPathLength(path, to ? to.segments.length : 0, path.raw);
				}

				const condition = mapCondition(clause.condition, space, whole, joinFieldPaths(to, path), mapping);

				return path === clause.path && condition === clause.condition ? clause : { condition, kind: 'field', path };
			}
			case 'logical': {
				const arms = mapList(clause.arms, arm => mapFilter(arm, space, from, to, mapping));

				return arms === clause.arms ? clause : { arms, kind: 'logical', op: clause.op };
			}
			case 'operator':
				if (clause.op === '$where' || clause.op === '$jsonSchema') mapping.reads.isByName = true;
				return clause;
		}
	});

	if (clauses === filter.clauses) return filter;

	const next = { ...filter, clauses };

	assertDistinct(next);

	return next;
}

/** `filter`, a whole filter, its paths moved from the row's root. */
export function mapFilterTree<TFilter extends FilterTree>(filter: TFilter, mapping: Mapping): TFilter {
	const space: Space = { isRow: true, read: (raw, base) => parsePath(raw, 'filter', { prefix: texts(base), resolve: mapping.resolve }), translate: rootTranslate(mapping, 'field', 'filter') };

	return mapFilter(filter, space, undefined, undefined, mapping);
}
