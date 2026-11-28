import type { ExpressionNode } from '../expression/nodes.js';
import type { ValueTake } from '../sites.js';
import type { AllItemNode, ConditionNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { Context, RootContext, within } from '../context.js';
import { ClauseError } from '../errors.js';
import { assertLiteral } from '../literal.js';
import { matches, PathMatch } from '../matcher.js';
import { FieldPath, joinFieldPaths, parsePath } from '../path.js';

/** What a transform of filter values reaches: `expr` adds the literals an `$expr` compares a matched field with (D12). */
export interface FilterValueOptions {
	expr?: boolean
}

const exprComparisons = new Set(['$cmp', '$eq', '$gt', '$gte', '$lt', '$lte', '$ne']);

/**
 * `filters` folded into one that matches what each matches: an empty one drops out, a lone one comes back as it is,
 * otherwise `{ $and: [...] }` with each whole, so no key of one can clobber another's.
 */
export function andFilters<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	const kept = filters.filter(filter => filter.clauses.length > 0);

	if (kept.length === 0) return filters[0] ?? { clauses: [], kind: 'filter' };
	if (kept.length === 1) return kept[0]!;

	return { clauses: [{ arms: kept, kind: 'logical', op: '$and' }], kind: 'filter' };
}

function canonicalClause(clause: FilterClause): FilterClause {
	switch (clause.kind) {
		case 'expr': return { expression: clause.expression, kind: 'expr' };
		case 'field': return { condition: canonicalCondition(clause.condition), kind: 'field', path: clause.path };
		case 'logical': return { arms: clause.arms.map(canonicalFilter), kind: 'logical', op: clause.op };
		case 'operator': return clause;
	}
}

function canonicalCondition(condition: ConditionNode): ConditionNode {
	if (condition.kind === 'equals') return condition;

	const [only, ...others] = condition.ops;

	// A bare regex is a pattern, and a bare object with `$` keys is operators: only other values mean what `$eq` does.
	if (only?.op === '$eq' && others.length === 0 && !(only.value instanceof RegExp) && !hasOperatorKey(only.value)) return { kind: 'equals', value: only.value };

	return { kind: 'operators', ops: condition.ops.map(canonicalOperator) };
}

/** `filter` with every node rebuilt from its parts, `{ $eq: value }` alone read as `value` where that means the same. */
export function canonicalFilter<TSchema>(filter: FilterTree<TSchema>): FilterTree<TSchema> {
	return { clauses: filter.clauses.map(canonicalClause), kind: 'filter' };
}

function canonicalMatch(match: ElementMatchNode): ElementMatchNode {
	return match.kind === 'filter' ? { filter: canonicalFilter(match.filter), kind: 'filter' } : { condition: { ...match.condition }, kind: 'condition' };
}

function canonicalOperator(node: FilterOperatorNode): FilterOperatorNode {
	switch (node.op) {
		case '$all': return { items: node.items.map(item => (item.kind === 'value' ? item : { kind: 'elemMatch', match: canonicalMatch(item.match) })), op: '$all' };
		case '$elemMatch': return { match: canonicalMatch(node.match), op: '$elemMatch' };
		case '$in':
		case '$nin':
			return { op: node.op, values: node.values };
		case '$not': return { condition: node.condition.kind === 'operators' ? { kind: 'operators', ops: node.condition.ops.map(canonicalOperator) } : node.condition, op: '$not' };
		default: return node;
	}
}

function hasOperatorKey(value: unknown): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).some(key => key.startsWith('$'));
}

function mapAllItem(item: AllItemNode, path: FieldPath, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context): AllItemNode {
	if (item.kind === 'elemMatch') {
		const mapped = mapElementMatch(item.match, path, match, take, options, context);

		return mapped === item.match ? item : { kind: 'elemMatch', match: mapped };
	}

	if (!matches(match, path)) return item;

	const value = takeValue(take, { context, op: '$all', path, role: 'operand', value: item.value });

	return Object.is(value, item.value) ? item : { kind: 'value', value };
}

function mapClause(clause: FilterClause, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context, base?: FieldPath): FilterClause {
	switch (clause.kind) {
		case 'expr': {
			if (!options.expr) return clause;

			const expression = mapExprLiterals(clause.expression, match, take, context);

			return expression === clause.expression ? clause : { expression, kind: 'expr' };
		}
		case 'field': {
			const path = joinFieldPaths(base, clause.path);
			const condition = mapCondition(clause.condition, path, match, take, options, context);

			return condition === clause.condition ? clause : { condition, kind: 'field', path: clause.path };
		}
		case 'logical': {
			const step = clause.op === '$and' ? 'and' : clause.op === '$or' ? 'or' : 'nor';
			const arms = mapList(clause.arms, arm => mapFilterTree(arm, match, take, options, within(context, step), base));

			return arms === clause.arms ? clause : { arms, kind: 'logical', op: clause.op };
		}
		case 'operator': return clause;
	}
}

function mapCondition(condition: ConditionNode, path: FieldPath, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context): ConditionNode {
	if (condition.kind === 'equals') {
		if (!matches(match, path)) return condition;

		const value = takeValue(take, { context, op: '$eq', path, role: 'operand', value: condition.value });

		return Object.is(value, condition.value) ? condition : { kind: 'equals', value };
	}

	const ops = mapList(condition.ops, node => mapOperator(node, path, match, take, options, context));

	return ops === condition.ops ? condition : { kind: 'operators', ops };
}

/** @internal An element match below `path`, mapped as {@link mapFilterTree} maps a filter. */
export function mapElementMatch(node: ElementMatchNode, path: FieldPath, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context): ElementMatchNode {
	if (node.kind === 'filter') {
		const filter = mapFilterTree(node.filter, match, take, options, within(context, 'elemMatch', path), path);

		return filter === node.filter ? node : { filter, kind: 'filter' };
	}

	const condition = mapCondition(node.condition, path, match, take, options, within(context, 'elemMatch', path));

	return condition === node.condition ? node : { condition, kind: 'condition' };
}

/** An `$expr`'s literals compared with a field `match` matches: `[$path, value]` in a comparison, the list of `$in`. */
function mapExprLiterals(node: ExpressionNode, match: PathMatch, take: ValueTake, context: Context): ExpressionNode {
	switch (node.kind) {
		case 'array': {
			const items = mapList(node.items, item => mapExprLiterals(item, match, take, context));

			return items === node.items ? node : { items, kind: 'array' };
		}
		case 'document': {
			const entries = mapList(node.entries, (entry) => {
				const value = mapExprLiterals(entry.value, match, take, context);

				return value === entry.value ? entry : { key: entry.key, value };
			});

			return entries === node.entries ? node : { entries, kind: 'document' };
		}
		case 'operator': {
			if (node.form === 'list' && (exprComparisons.has(node.op) || node.op === '$in') && node.args.length === 2) {
				const [left, right] = node.args as [ExpressionNode, ExpressionNode];
				const field = rowFieldRef(left) ?? rowFieldRef(right);

				if (field && matches(match, field)) {
					const mapLiteral = (side: ExpressionNode): ExpressionNode => {
						if (node.op === '$in' && side === right && side.kind === 'array') {
							const items = mapList(side.items, item => mapLiteral(item));

							return items === side.items ? side : { items, kind: 'array' };
						}
						if (side.kind !== 'value') return side;

						const value = takeValue(take, { context, op: node.op, path: field, role: 'operand', value: side.value });

						return Object.is(value, side.value) ? side : { kind: 'value', value };
					};
					const args = mapList(node.args, side => (rowFieldRef(side) ? side : mapLiteral(side)));

					return args === node.args ? node : { ...node, args, raw: undefined } as ExpressionNode;
				}
			}

			if (node.form === 'list' || node.form === 'single') {
				const args = mapList(node.args, arg => mapExprLiterals(arg, match, take, context));

				return args === node.args ? node : { ...node, args, raw: undefined } as ExpressionNode;
			}

			return node;
		}
		default: return node;
	}
}

/** @internal `filter` with each matched value replaced by `take`'s result; the same tree when none changes. */
export function mapFilterTree<TSchema>(filter: FilterTree<TSchema>, match: PathMatch, take: ValueTake, options: FilterValueOptions = {}, context: Context = RootContext, base?: FieldPath): FilterTree<TSchema> {
	const clauses = mapList(filter.clauses, clause => mapClause(clause, match, take, options, context, base));

	return clauses === filter.clauses ? filter : { clauses, kind: 'filter' };
}

/** @internal `list` with each item mapped; the same list when none changes. */
export function mapList<T>(list: readonly T[], map: (item: T, index: number) => T): readonly T[] {
	let result: T[] | undefined;

	for (const [index, item] of list.entries()) {
		const mapped = map(item, index);

		if (mapped !== item) (result ??= list.slice())[index] = mapped;
	}

	return result ?? list;
}

function mapOperator(node: FilterOperatorNode, path: FieldPath, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context): FilterOperatorNode {
	switch (node.op) {
		case '$all': {
			const items = mapList(node.items, item => mapAllItem(item, path, match, take, options, context));

			return items === node.items ? node : { items, op: '$all' };
		}
		case '$elemMatch': {
			const mapped = mapElementMatch(node.match, path, match, take, options, context);

			return mapped === node.match ? node : { match: mapped, op: '$elemMatch' };
		}
		case '$eq':
		case '$gt':
		case '$gte':
		case '$lt':
		case '$lte':
		case '$ne': {
			if (!matches(match, path)) return node;

			const value = takeValue(take, { context, op: node.op, path, role: 'operand', value: node.value });

			return Object.is(value, node.value) ? node : { op: node.op, value };
		}
		case '$in':
		case '$nin': {
			if (!matches(match, path)) return node;

			const values = mapList(node.values, value => takeValue(take, { context, op: node.op, path, role: 'operand', value }));

			return values === node.values ? node : { op: node.op, values };
		}
		case '$not': {
			if (node.condition.kind === 'equals') return node;

			const condition = mapCondition(node.condition, path, match, take, options, within(context, 'not'));

			return condition === node.condition ? node : { condition, op: '$not' };
		}
		default: return node;
	}
}

/**
 * `filters` folded into one that matches what any matches: a lone one comes back as it is, one matching everything
 * (empty) makes the fold match everything, otherwise `{ $or: [...] }`.
 */
export function orFilters<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	if (filters.length === 0) throw new ClauseError('InvalidClause', '', 'or() needs at least one filter');

	const empty = filters.find(filter => filter.clauses.length === 0);

	if (empty) return empty;
	if (filters.length === 1) return filters[0]!;

	return { clauses: [{ arms: filters, kind: 'logical', op: '$or' }], kind: 'filter' };
}

/** `node` as the path of the row it reads, when it is `'$path'` or `'$$ROOT.path'`/`'$$CURRENT.path'`. */
function rowFieldRef(node: ExpressionNode): FieldPath | undefined {
	if (node.kind === 'fieldRef') return node.path;
	if (node.kind === 'variable' && (node.name === 'ROOT' || node.name === 'CURRENT') && node.path) return parsePath(node.path.raw, 'expression');

	return undefined;
}

/** `take`'s value for `site`, refused where it would read as something else: operators, or a key no field may have. */
export function takeValue(take: ValueTake, site: Parameters<ValueTake>[0]): unknown {
	const value = take(site);

	if (!Object.is(value, site.value)) assertLiteral(value, site.path.raw);

	return value;
}
