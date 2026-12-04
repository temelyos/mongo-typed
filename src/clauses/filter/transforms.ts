import type { ArgNode, ExpressionNode } from '../expression/nodes.js';
import type { ValueTake } from '../sites.js';
import type { AllItemNode, ConditionNode, ElementMatchNode, FilterClause, FilterOperatorNode, FilterTree } from './nodes.js';

import { Context, RootContext, within } from '../context.js';
import { ClauseError } from '../errors.js';
import { constantNode, constantOf } from '../expression/constant.js';
import { matches, PathMatch } from '../matcher.js';
import { FieldPath, joinFieldPaths, parsePath } from '../path.js';
import { isPlainObject } from '../shared/objects.js';
import { parsedFrom } from '../shared/raw.js';
import { assertInValue, holdsDbRefKeys } from '../shared/values.js';
import { mapList, takeValue } from '../shared/walk.js';
import { assertAllValue } from './parse.js';

/** What a transform of filter values reaches: `expr` adds the constants an `$expr` compares a matched field with. */
export interface FilterValueOptions {
	expr?: boolean
}

const exprComparisons = new Set(['$cmp', '$eq', '$gt', '$gte', '$lt', '$lte', '$ne']);

function isPattern(value: unknown): boolean {
	return value instanceof RegExp || (value !== null && typeof value === 'object' && (value as { _bsontype?: unknown })._bsontype === 'BSONRegExp');
}

function mapAllItem(item: AllItemNode, path: FieldPath, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context): AllItemNode {
	if (item.kind === 'elemMatch') {
		const mapped = mapElementMatch(item.match, path, match, take, options, context);

		return mapped === item.match ? item : { kind: 'elemMatch', match: mapped };
	}

	if (!matches(match, path)) return item;

	const value = takeOperand(take, { context, op: '$all', path, role: 'operand', value: item.value });

	return Object.is(value, item.value) ? item : { kind: 'value', value };
}

function mapClause(clause: FilterClause, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context, base?: FieldPath): FilterClause {
	switch (clause.kind) {
		// A deferred clause is a later parse's to read.
		case 'deferred': return clause;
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

/**
 * `condition` mapped. A value compared whole goes back under `$eq` where it would read otherwise: a pattern, a document
 * that reads as operators, and, as an element's condition (`isElement`: a `$pull`'s, an `$elemMatch`'s), any document,
 * which reads as a filter on the element's fields, a DBRef too. A DBRef's own field (`$ref`, `$id`, `$db`) compares its
 * value whole, whatever it is.
 */
function mapCondition(condition: ConditionNode, path: FieldPath, match: PathMatch, take: ValueTake, options: FilterValueOptions, context: Context, isElement = false): ConditionNode {
	if (condition.kind === 'equals') {
		if (!matches(match, path)) return condition;

		const value = takeValue(take, { context, op: '$eq', path, role: 'operand', value: condition.value });

		if (Object.is(value, condition.value)) return condition;
		// A clause ends at a value key only where it is a DBRef's own field: it compares its value whole, whatever it is.
		if (path.segments.at(-1)?.kind === 'valueKey') return { kind: 'equals', value };

		return (isPattern(value) && !isPattern(condition.value)) || (isElement ? isPlainObject(value) : readsAsOperators(value)) ? { kind: 'operators', ops: [{ op: '$eq', value }] } : { kind: 'equals', value };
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

	const condition = mapCondition(node.condition, path, match, take, options, within(context, 'elemMatch', path), true);

	return condition === node.condition ? node : { condition, kind: 'condition' };
}

/** A named argument mapped by {@link mapExprLiterals}; one that isn't evaluated (`kind: 'literal'`) is kept. */
function mapExprArg(arg: ArgNode<any>, match: PathMatch, take: ValueTake, context: Context, isCurrentRow: boolean): ArgNode<any> {
	switch (arg.kind) {
		case 'branches': {
			const branches = mapList(arg.branches, (branch) => {
				const caseNode = mapExprLiterals(branch.args.case, match, take, context, isCurrentRow);
				const thenNode = mapExprLiterals(branch.args.then, match, take, context, isCurrentRow);

				return caseNode === branch.args.case && thenNode === branch.args.then ? branch : { args: { case: caseNode, then: thenNode } };
			});

			return branches === arg.branches ? arg : { branches, kind: 'branches' };
		}
		case 'literal': return arg;
		case 'vars': {
			const vars = mapList(arg.vars, (each) => {
				const value = mapExprLiterals(each.value, match, take, context, isCurrentRow);

				return value === each.value ? each : { name: each.name, value };
			});

			return vars === arg.vars ? arg : { kind: 'vars', vars };
		}
		default: return mapExprLiterals(arg, match, take, context, isCurrentRow);
	}
}

/**
 * An `$expr`'s constants compared with a field `match` matches: `[$path, value]` in a comparison, the list of `$in`, at
 * any depth, through list and named arguments alike, each offered as it would be at the top. A constant is a value, a
 * `$literal`, or a list or document of nothing but constants, offered whole (`constantOf`); a list or document holding
 * anything else is walked. `isCurrentRow`: `CURRENT` is still the row; below a `$let`, `$map` or `$filter` rebinding
 * it, a `'$path'` reads the bound value, so only `'$$ROOT.path'` pairs there.
 */
function mapExprLiterals(node: ExpressionNode, match: PathMatch, take: ValueTake, context: Context, isCurrentRow = true): ExpressionNode {
	switch (node.kind) {
		case 'array': {
			const items = mapList(node.items, item => mapExprLiterals(item, match, take, context, isCurrentRow));

			return items === node.items ? node : { items, kind: 'array' };
		}
		case 'document': {
			const entries = mapList(node.entries, (entry) => {
				const value = mapExprLiterals(entry.value, match, take, context, isCurrentRow);

				return value === entry.value ? entry : { key: entry.key, value };
			});

			return entries === node.entries ? node : { entries, kind: 'document' };
		}
		case 'operator': {
			if (node.form === 'list' && (exprComparisons.has(node.op) || node.op === '$in') && node.args.length === 2) {
				const [left, right] = node.args as [ExpressionNode, ExpressionNode];
				const field = rowFieldRef(left, isCurrentRow) ?? rowFieldRef(right, isCurrentRow);

				if (field && matches(match, field)) {
					const mapLiteral = (side: ExpressionNode): ExpressionNode => {
						if (node.op === '$in' && side === right && side.kind === 'array') {
							const items = mapList(side.items, item => mapLiteral(item));

							return items === side.items ? side : { items, kind: 'array' };
						}
						const constant = constantOf(side);

						if (!constant) return mapExprLiterals(side, match, take, context, isCurrentRow);

						const given = constant.value;

						// A list `$in` takes as a constant ($literal's, or one a mapping put back): each item is a value.
						if (node.op === '$in' && side === right && Array.isArray(given)) {
							const items = mapList(given, item => takeValue(take, { context, op: node.op, path: field, role: 'operand', value: item }));

							return items === given ? side : constantNode(items);
						}

						const value = takeValue(take, { context, op: node.op, path: field, role: 'operand', value: given });

						// A mapped value goes back as a constant, wrapped in $literal where it would read as an expression; a list or
						// document left as offered (the value constantOf built) keeps its node.
						return Object.is(value, given) ? side : constantNode(value);
					};
					const args = mapList(node.args, side => (rowFieldRef(side, isCurrentRow) ? side : mapLiteral(side)));

					return args === node.args ? node : parsedFrom({ ...node, args }, undefined) as ExpressionNode;
				}
			}

			if (node.form === 'list' || node.form === 'single') {
				const args = mapList(node.args, arg => mapExprLiterals(arg, match, take, context, isCurrentRow));

				return args === node.args ? node : parsedFrom({ ...node, args }, undefined) as ExpressionNode;
			}

			if (node.form === 'named') {
				const named = node.args as Record<string, ArgNode<any> | undefined>;
				const rebound = rebindsCurrent(node.op, named);
				const args: Record<string, ArgNode<any> | undefined> = {};
				let isChanged = false;

				for (const [name, arg] of Object.entries(named)) {
					args[name] = arg && mapExprArg(arg, match, take, context, isCurrentRow && name !== rebound);
					if (args[name] !== arg) isChanged = true;
				}

				return isChanged ? { ...node, args } as ExpressionNode : node;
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

			const value = takeOperand(take, { context, op: node.op, path, role: 'operand', value: node.value });

			return Object.is(value, node.value) ? node : { op: node.op, value };
		}
		case '$in':
		case '$nin': {
			if (!matches(match, path)) return node;

			const values = mapList(node.values, value => takeOperand(take, { context, op: node.op, path, role: 'operand', value }));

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

/** Whether `value`, written as a field's condition, reads as operators rather than as a document compared whole. */
function readsAsOperators(value: unknown): boolean {
	return isPlainObject(value) && !holdsDbRefKeys(value) && Object.keys(value).some(key => key.startsWith('$'));
}

/** The argument of `op` read with `CURRENT` rebound by its own `vars` or `as`, if any. */
function rebindsCurrent(op: string, args: Record<string, ArgNode<any> | undefined>): string | undefined {
	const as = args['as'];
	const vars = args['vars'];

	switch (op) {
		case '$filter': return as?.kind === 'literal' && as.value === 'CURRENT' ? 'cond' : undefined;
		case '$let': return vars?.kind === 'vars' && vars.vars.some(({ name }) => name === 'CURRENT') ? 'in' : undefined;
		case '$map': return as?.kind === 'literal' && as.value === 'CURRENT' ? 'in' : undefined;
		default: return undefined;
	}
}

/**
 * `node` as the path of the row it reads, when it is `'$$ROOT.path'`, or, while `CURRENT` is the row (`isCurrentRow`),
 * `'$path'` or `'$$CURRENT.path'`.
 */
function rowFieldRef(node: ExpressionNode, isCurrentRow: boolean): FieldPath | undefined {
	if (node.kind === 'fieldRef') return isCurrentRow ? node.path : undefined;
	if (node.kind === 'variable' && (node.name === 'ROOT' || (node.name === 'CURRENT' && isCurrentRow)) && node.path) return parsePath(node.path.raw, 'expression');

	return undefined;
}

/**
 * The operand `take` maps `site`'s to. A regular expression where a value was would match as a pattern, or be refused,
 * anywhere but under `$eq`; refused, so the mapped filter keeps its operator's meaning, as is an element of `$in` or
 * `$nin` that reads as operators, and one of `$all` that reads as `$elemMatch`. A bare equality is rewritten to `$eq`
 * by its caller.
 */
function takeOperand(take: ValueTake, site: Parameters<ValueTake>[0]): unknown {
	const at = site.path.raw;
	const value = takeValue(take, site, site.op === '$in' || site.op === '$nin' ? item => assertInValue(item, at) : site.op === '$all' ? item => assertAllValue(item, at) : undefined);

	if (site.op !== '$eq' && isPattern(value) && !isPattern(site.value)) {
		throw new ClauseError('InvalidOperand', site.path.raw, `A value mapped to a regular expression at '${site.path.raw}' would no longer be a value under ${site.op}`);
	}

	return value;
}
