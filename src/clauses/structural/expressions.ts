/**
 * The paths an expression reads, moved: each `'$path'` reference and each `'$$ROOT.path'` or `'$$CURRENT.path'`, all of
 * them paths from the row's root, and, by `variable`, the reads below its own variables. The same node comes back
 * where no path moves.
 */
import type { ArgNode, ExpressionNode, VariableNode } from '../expression/nodes.js';
import type { FieldPath } from '../path.js';

import { mapList } from '../shared/walk.js';

/** A path from the row's root, moved: the new one, or `undefined` to keep it. */
export type Translate = (path: FieldPath) => FieldPath | undefined;

/** A read below a variable, moved: the node rewritten, or `undefined` to keep it. */
export type VariableTranslate = (node: VariableNode) => VariableNode | undefined;

function mapArg(arg: ArgNode<any>, translate: Translate, variable?: VariableTranslate): ArgNode<any> {
	switch (arg.kind) {
		case 'branches': {
			const branches = mapList(arg.branches, (branch) => {
				const caseNode = mapExpressionPaths(branch.args.case, translate, variable);
				const thenNode = mapExpressionPaths(branch.args.then, translate, variable);

				return caseNode === branch.args.case && thenNode === branch.args.then ? branch : { args: { case: caseNode, then: thenNode } };
			});

			return branches === arg.branches ? arg : { branches, kind: 'branches' };
		}
		case 'literal': return arg;
		case 'vars': {
			const vars = mapList(arg.vars, (each) => {
				const value = mapExpressionPaths(each.value, translate, variable);

				return value === each.value ? each : { name: each.name, value };
			});

			return vars === arg.vars ? arg : { kind: 'vars', vars };
		}
		default: return mapExpressionPaths(arg, translate, variable);
	}
}

/** `node` with each path it reads from the row's root moved by `translate`. */
export function mapExpressionPaths(node: ExpressionNode, translate: Translate, variable?: VariableTranslate): ExpressionNode {
	switch (node.kind) {
		case 'array': {
			const items = mapList(node.items, item => mapExpressionPaths(item, translate, variable));

			return items === node.items ? node : { items, kind: 'array' };
		}
		case 'document': {
			const entries = mapList(node.entries, (entry) => {
				const value = mapExpressionPaths(entry.value, translate, variable);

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
					args[name] = arg && mapArg(arg, translate, variable);
					if (args[name] !== arg) isChanged = true;
				}

				return isChanged ? { ...node, args } as ExpressionNode : node;
			}

			const args = mapList(node.args, arg => mapExpressionPaths(arg, translate, variable));

			return args === node.args ? node : { ...node, args } as ExpressionNode;
		}
		case 'value': return node;
		case 'variable': {
			// A variable of the expression's own, read below: `variable` follows it, or keeps it.
			if (node.name !== 'ROOT' && node.name !== 'CURRENT') return variable?.(node) ?? node;
			if (!node.path) return node;

			const path = translate(node.path);

			return path ? { kind: 'variable', name: node.name, path, raw: `$$${node.name}.${path.raw}` } : node;
		}
	}
}
