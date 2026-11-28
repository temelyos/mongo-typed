/**
 * The paths an expression reads, moved: each `'$path'` reference and each `'$$ROOT.path'` or `'$$CURRENT.path'`, all of
 * them paths from the row's root. The same node comes back where no path moves.
 */
import type { ArgNode, ExpressionNode } from '../expression/nodes.js';
import type { FieldPath } from '../path.js';

import { EXPR_OPERATORS, ExprOperatorName } from '../operators/expression.js';
import { mapList } from '../shared/walk.js';

/** A path from the row's root, moved: the new one, or `undefined` to keep it. */
export type Translate = (path: FieldPath) => FieldPath | undefined;

function mapArg(arg: ArgNode<any>, translate: Translate): ArgNode<any> {
	switch (arg.kind) {
		case 'branches': {
			const branches = mapList(arg.branches, (branch) => {
				const caseNode = mapExpressionPaths(branch.args.case, translate);
				const thenNode = mapExpressionPaths(branch.args.then, translate);

				return caseNode === branch.args.case && thenNode === branch.args.then ? branch : { args: { case: caseNode, then: thenNode } };
			});

			return branches === arg.branches ? arg : { branches, kind: 'branches' };
		}
		case 'literal': return arg;
		case 'vars': {
			const vars = mapList(arg.vars, (each) => {
				const value = mapExpressionPaths(each.value, translate);

				return value === each.value ? each : { name: each.name, value };
			});

			return vars === arg.vars ? arg : { kind: 'vars', vars };
		}
		default: return mapExpressionPaths(arg, translate);
	}
}

/** `node` with each path it reads from the row's root moved by `translate`. */
export function mapExpressionPaths(node: ExpressionNode, translate: Translate): ExpressionNode {
	switch (node.kind) {
		case 'array': {
			const items = mapList(node.items, item => mapExpressionPaths(item, translate));

			return items === node.items ? node : { items, kind: 'array' };
		}
		case 'document': {
			const entries = mapList(node.entries, (entry) => {
				const value = mapExpressionPaths(entry.value, translate);

				return value === entry.value ? entry : { key: entry.key, value };
			});

			return entries === node.entries ? node : { entries, kind: 'document' };
		}
		case 'fieldRef': {
			const path = translate(node.path);

			return path ? { kind: 'fieldRef', path, raw: `$${path.raw}` } : node;
		}
		case 'operator': {
			if (node.form === 'literal') return node;
			if (node.form === 'named') {
				const named = node.args as Record<string, ArgNode<any> | undefined>;
				let isChanged = false;
				const args: Record<string, ArgNode<any> | undefined> = {};

				for (const [name, arg] of Object.entries(named)) {
					args[name] = arg && mapArg(arg, translate);
					if (args[name] !== arg) isChanged = true;
				}

				return isChanged ? { ...node, args } as ExpressionNode : node;
			}

			const args = mapList(node.args, arg => mapExpressionPaths(arg, translate));

			return args === node.args ? node : { ...node, args } as ExpressionNode;
		}
		case 'value': return node;
		case 'variable': {
			if ((node.name !== 'ROOT' && node.name !== 'CURRENT') || !node.path) return node;

			const path = translate(node.path);

			return path ? { kind: 'variable', name: node.name, path, raw: `$$${node.name}.${path.raw}` } : node;
		}
	}
}

const byName: ReadonlySet<string> = new Set(['$getField', '$setField', '$unsetField']);
const rowNames: ReadonlySet<unknown> = new Set(['CURRENT', 'ROOT']);

/**
 * Whether `node` reads a field of the row no path of it names, so moving paths can't follow it: a `$getField`,
 * `$setField` or `$unsetField` (each names its field as a string), a script, `ROOT` or `CURRENT` rebound by `$let`
 * or an iteration's `as`. A variable bound outside it reads no field of the row.
 */
export function readsUnseen(node: ExpressionNode): boolean {
	const stack: unknown[] = [node];

	while (stack.length > 0) {
		const each = stack.pop() as { args?: Record<string, { kind?: unknown, value?: unknown } | undefined>, form?: unknown, kind?: unknown, op?: string, vars?: readonly { name: string }[] } | null;

		if (each === null || typeof each !== 'object') continue;
		if (Array.isArray(each)) {
			stack.push(...each);
			continue;
		}
		if (each.kind === 'operator' && typeof each.op === 'string') {
			if (byName.has(each.op) || 'isOpaque' in EXPR_OPERATORS[each.op as ExprOperatorName]) return true;
			if (each.form === 'named' && rowNames.has(each.args?.['as']?.value)) return true;
		}
		if (each.kind === 'vars' && each.vars?.some(({ name }) => rowNames.has(name))) return true;
		// A constant's value is data, never an operator.
		if (each.kind === 'value' || each.kind === 'literal' || each.form === 'literal') continue;
		stack.push(...Object.values(each));
	}

	return false;
}
