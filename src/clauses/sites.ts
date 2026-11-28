import type { Context } from './context.js';
import type { FieldPath } from './path.js';

/** Where a value sits, as a transform of values sees it. */
export interface ValueSite {
	context: Context,
	/** The operator the value is an operand of or stored by: `$eq` for a filter value given bare, `$set` for a stored one. */
	op: string,
	/** The field it is a value of, from the clause's root. */
	path: FieldPath,
	/** `operand` for a value a filter compares with, `stored` for one a write or a document stores. */
	role: 'operand' | 'stored',
	value: unknown
}

/** What a transform of values does at each site it matches; it returns the value to keep there. */
export type ValueTake = (site: ValueSite) => unknown;
