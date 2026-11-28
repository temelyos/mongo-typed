import { FieldPath, fieldReadings, parsePath } from './path.js';

/** Which paths a query or transform acts on. */
export type PathMatch = ((path: FieldPath) => boolean) | PathMatcher;

/** Matches a path by the field it names ({@link FieldPath.field}), positions and indexes left out. */
export interface PathMatcher {
	matches(path: FieldPath): boolean,
	readonly paths: readonly string[]
}

export function matches(match: PathMatch, path: FieldPath): boolean {
	return typeof match === 'function' ? match(path) : match.matches(path);
}

/**
 * A matcher for `paths`, each read as the field it names: `lines.productId` matches `lines.0.productId` and
 * `lines.$[e].productId`. Digits nothing told apart match by either reading, as an index or as a key.
 */
export function pathMatcher(paths: readonly (FieldPath | string)[]): PathMatcher {
	const fields = new Set(paths.map(entry => (typeof entry === 'string' ? parsePath(entry, 'update').field : entry.field)));

	return {
		matches: path => fieldReadings(path).some(reading => fields.has(reading)),
		paths: [...fields]
	};
}
