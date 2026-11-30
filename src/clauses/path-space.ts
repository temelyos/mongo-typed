/** The paths the arbitraries draw from: a model's own (`pathSpace(model)` in `mongo-typed/clauses/zod`), in place of generic ones. */
export type PathSpace = readonly PathSpaceEntry[];

/** A path a model declares, and what it holds: a field's value, a list, a record of keys, or an object of fields. */
export interface PathSpaceEntry {
	kind: 'array' | 'field' | 'object' | 'record',
	path: string
}
