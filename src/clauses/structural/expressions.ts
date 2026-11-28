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

/** What of an expression's reads a move of paths can't follow. */
export interface UnfollowedReads {
	/** Paths whose fields it reads through a variable (`$$line.qty` over `$lines`): moving a path below one breaks it; `''` the row's. */
	readonly below: Set<string>,
	/** It reads a field by name (`$getField` and its kin) or runs a script: no move can follow it. */
	isByName: boolean,
	/** It reads the row whole (`$$ROOT`, `$$CURRENT`), or rebinds either: any move changes what it reads. */
	isWholeRow: boolean
}

const byName: ReadonlySet<string> = new Set(['$getField', '$setField', '$unsetField']);
const rowNames: ReadonlySet<string> = new Set(['CURRENT', 'ROOT']);

/** The stored path `node` stands for, under `scope`'s variables: a reference's, a variable's; `undefined` for a value computed. */
function baseOf(node: ExpressionNode | undefined, scope: ReadonlyMap<string, string | undefined>): string | undefined {
	if (node?.kind === 'fieldRef') return node.path.raw;
	if (node?.kind !== 'variable') return undefined;

	const base = scope.has(node.name) ? scope.get(node.name) : rowNames.has(node.name) ? '' : undefined;

	if (base === undefined) return undefined;

	return node.path ? (base === '' ? node.path.raw : `${base}.${node.path.raw}`) : base;
}

function readArg(arg: ArgNode<any> | undefined, scope: ReadonlyMap<string, string | undefined>, found: UnfollowedReads): void {
	if (!arg) return;

	switch (arg.kind) {
		case 'branches':
			for (const branch of arg.branches) for (const each of Object.values(branch.args)) readArg(each as ArgNode<any>, scope, found);
			return;
		case 'literal': return;
		case 'vars':
			for (const { value } of arg.vars) readNode(value, scope, found);
			return;
		default: readNode(arg, scope, found);
	}
}

function readNode(node: ExpressionNode, scope: ReadonlyMap<string, string | undefined>, found: UnfollowedReads): void {
	switch (node.kind) {
		case 'array':
			for (const item of node.items) readNode(item, scope, found);
			return;
		case 'document':
			for (const { value } of node.entries) readNode(value, scope, found);
			return;
		case 'fieldRef':
		case 'value':
			return;
		case 'variable': {
			const isRow = rowNames.has(node.name) && !scope.has(node.name);

			if (isRow) {
				if (!node.path) found.isWholeRow = true;
				return;
			}

			const base = scope.get(node.name);

			// A variable standing for a stored path, read below it: the move can't follow what it reads there.
			if (base !== undefined && node.path) found.below.add(base);
			else if (base === '') found.isWholeRow = true;
			return;
		}
		case 'operator': {
			if (byName.has(node.op) || 'isOpaque' in EXPR_OPERATORS[node.op as ExprOperatorName]) found.isByName = true;
			if (node.form === 'literal') return;
			if (node.form !== 'named') {
				for (const arg of node.args) readNode(arg, scope, found);
				return;
			}

			const args = node.args as Record<string, ArgNode<any> | undefined>;
			const inner = new Map(scope);

			switch (node.op) {
				case '$let': {
					const vars = args['vars'];

					for (const { name, value } of vars?.kind === 'vars' ? vars.vars : []) {
						readNode(value, scope, found);
						if (rowNames.has(name)) found.isWholeRow = true;
						inner.set(name, baseOf(value, scope));
					}
					readArg(args['in'], inner, found);
					return;
				}
				case '$filter':
				case '$map':
				case '$reduce': {
					const as = args['as'];
					const name = node.op === '$reduce' ? 'this' : as?.kind === 'literal' && typeof as.value === 'string' ? as.value : 'this';

					if (rowNames.has(name)) found.isWholeRow = true;
					inner.set(name, baseOf(args['input'] as ExpressionNode | undefined, scope));
					if (node.op === '$reduce') inner.set('value', undefined);

					for (const [key, arg] of Object.entries(args)) readArg(arg, key === 'in' || key === 'cond' ? inner : scope, found);
					return;
				}
				case '$sortArray': {
					const base = baseOf(args['input'] as ExpressionNode | undefined, scope);

					// Sorting by the elements' fields names them: a move below the array can't follow.
					if (base !== undefined && args['sortBy']?.kind === 'literal' && typeof args['sortBy'].value === 'object') found.below.add(base);
					break;
				}
			}

			for (const arg of Object.values(args)) readArg(arg, scope, found);
		}
	}
}

/** What of `node`'s reads a move of paths can't follow, added to `found`. */
export function unfollowedReads(node: ExpressionNode, found: UnfollowedReads): UnfollowedReads {
	readNode(node, new Map(), found);

	return found;
}
