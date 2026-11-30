/** `mapPaths` for a filter: its fields, through logical arms and element filters, its deferred keys and `$expr`'s reads. */
import type { ConditionNode, ElementMatchNode, FilterClause, FilterTree } from '../../filter/nodes.js';
import type { Mapping, Space } from './shared.js';

import { assertFilterPathLength } from '../../filter/parse.js';
import { childPath, FieldPath, joinFieldPaths, parsePath } from '../../path.js';
import { isPlainObject } from '../../shared/objects.js';
import { mapList } from '../../shared/walk.js';
import { mapExpressionPaths } from '../expressions.js';
import { assertDistinct } from '../filters.js';
import { gatherReads, referenceTranslate, refused, relativeKeys, rootTranslate, texts, touch } from './shared.js';

/** The values `condition` compares its field (or, below `$elemMatch`, its elements) with, whole: operands, list items. */
export function comparedValues(condition: ConditionNode): unknown[] {
	if (condition.kind === 'equals') return [condition.value];

	return condition.ops.flatMap((node): unknown[] => {
		switch (node.op) {
			case '$all': return node.items.flatMap(item => (item.kind === 'value' ? [item.value] : item.match.kind === 'condition' ? comparedValues(item.match.condition) : []));
			case '$elemMatch': return node.match.kind === 'condition' ? comparedValues(node.match.condition) : [];
			case '$not': return comparedValues(node.condition);
			default: return 'values' in node ? [...node.values] : 'value' in node ? [node.value] : [];
		}
	});
}

/** Whether `value` holds an object, whose keys name fields a rename can't rewrite. */
function holdsObject(value: unknown): boolean {
	return isPlainObject(value) || (Array.isArray(value) && value.some(holdsObject));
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

/** A deferred clause's key moved whole, read without a schema (it isn't the filter's), its prefix moved alike; its value is the later parse's, which no rename reaches into. */
function mapDeferred(clause: Extract<FilterClause, { kind: 'deferred' }>, mapping: Mapping): FilterClause {
	touch(mapping, 'whole', clause.path);

	const path = rootTranslate(mapping, 'filter', false)(clause.path) ?? clause.path;
	const prefix = rootTranslate(mapping, 'filter')(clause.prefix) ?? clause.prefix;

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

				// An object it compares with is read whole, and its keys are read relative to it.
				const objects = comparedValues(clause.condition).filter(holdsObject);

				for (const row of space.rowsOf(whole)) {
					touch(mapping, objects.length > 0 ? 'whole' : 'read', row);
					for (const value of objects) relativeKeys(mapping, row, value);
				}
				if (moved) {
					if (to && !moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);
					path = clause.path.segments.some(segment => segment.kind === 'valueKey') ? valueKeysBelow(clause.path, to, space) : to ? space.read(moved.raw.slice(to.raw.length + 1), to) : moved;
					assertFilterPathLength(path, to ? to.segments.length : 0, moved.raw);
				}

				const condition = mapCondition(clause.condition, space, whole, joinFieldPaths(to, path), mapping);

				return path === clause.path && condition === clause.condition ? clause : { condition, kind: 'field', path };
			}
			case 'logical': {
				const arms = mapList(clause.arms, arm => mapFilter(arm, space, from, to, mapping));

				return arms === clause.arms ? clause : { arms, kind: 'logical', op: clause.op };
			}
			case 'operator':
				if (clause.op === '$where' || clause.op === '$jsonSchema') mapping.reads.unknowable ??= `The filter reads fields by name (${clause.op})`;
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
	const space: Space = { read: (raw, base) => parsePath(raw, 'filter', { prefix: texts(base), resolve: mapping.resolve }), resolve: mapping.resolve, rowsOf: path => [path], translate: rootTranslate(mapping, 'filter') };

	return mapFilter(filter, space, undefined, undefined, mapping);
}

/**
 * `path`, a DBRef's own fields (value keys, which no rename names), at its element's new place `to`: the same keys,
 * declared as the target schema reads them there.
 */
function valueKeysBelow(path: FieldPath, to: FieldPath | undefined, space: Space): FieldPath {
	const base = to ? texts(to) : [];

	return path.segments.reduce((at, segment) => childPath(at, segment, space.resolve?.([...base, ...texts(at)], segment.text).isDeclared), { field: '', raw: '', segments: [] } as FieldPath);
}
