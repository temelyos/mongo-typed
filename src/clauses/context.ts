import type { FieldPath } from './path.js';

/**
 * Where a node sits, as a query or transform reaches it: the logical operators above it, outermost first, and the
 * array path an element filter is read below. Computed on the way down, never stored, so a node shared by two trees
 * is read in each one's context.
 */
export interface Context {
	readonly base?: FieldPath,
	readonly logical: readonly LogicalStep[]
}

export type LogicalStep = 'and' | 'elemMatch' | 'nor' | 'not' | 'or';

export const RootContext: Context = { logical: [] };

export function within(context: Context, step: LogicalStep, base?: FieldPath): Context {
	return { base: base ?? context.base, logical: [...context.logical, step] };
}
