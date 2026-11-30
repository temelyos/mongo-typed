import { ClauseError } from './errors.js';
import { FieldPath, parsePath, Segment } from './path.js';
import { assertList } from './shared/walk.js';

/** Which paths a query or transform acts on: a matcher, or a test of each path. */
export type PathMatch = ((path: FieldPath) => boolean) | PathMatcher;

/** Matches a path by the field it names, positions and indexes left out. */
export interface PathMatcher {
	/**
	 * The relations it matches by, as `PathMatcherOptions.relation` gave them; a hand-written matcher may leave it out,
	 * which a transform reads as `exact` or `within`.
	 */
	readonly accepts?: NonNullable<PathMatcherOptions['relation']>,
	matches(path: FieldPath): boolean,
	readonly paths: readonly FieldPath[],
	/** How `path` relates to the closest of the matcher's paths: it names it (`exact`), lies below it (`within`), or above it (`covers`). */
	relation(path: FieldPath): PathRelation | undefined
}

/**
 * Which relations a matcher accepts: `exact` (the default) the path itself; `within` it or below it; `covers` it or
 * above it, as an equality on `token` compares `token.ciphertext`; `overlaps` any of these.
 */
export interface PathMatcherOptions {
	relation?: 'covers' | 'exact' | 'overlaps' | 'within'
}

/** How a path a matcher was given relates to one it is asked about, field by field. */
export type PathRelation = 'covers' | 'exact' | 'within';

const accepted: Readonly<Record<NonNullable<PathMatcherOptions['relation']>, readonly PathRelation[]>> = {
	covers: ['exact', 'covers'],
	exact: ['exact'],
	overlaps: ['exact', 'within', 'covers'],
	within: ['exact', 'within']
};

/**
 * Refuses a matcher a transform can't act by: one matching paths above its own (`covers`, `overlaps`), whose value
 * holds more than the path it was given, so a mapping of it would rewrite fields beside that path.
 */
export function assertTransformMatch(match: PathMatch): void {
	if (typeof match !== 'function' && (match.accepts === 'covers' || match.accepts === 'overlaps')) {
		throw new ClauseError('InvalidClause', '', `A transform matches its paths exact or within them, not by '${match.accepts}'`);
	}
}

/** Whether `segment` names no field when read: a position, an index, a positional operator. */
function isSkipped(segment: Segment): boolean {
	return segment.kind !== 'field' && segment.kind !== 'key' && segment.kind !== 'digits' && segment.kind !== 'valueKey';
}

export function matches(match: PathMatch, path: FieldPath): boolean {
	return typeof match === 'function' ? match(path) : match.matches(path);
}

/**
 * A matcher for `paths`, compared field by field: positions, indexes and positional operators name no field, so
 * `lines.productId` matches `lines.0.productId` and `lines.$[e].productId`; digits nothing told apart (`digits`
 * segments, on either side) are tried both as a position and as a key. A string is read as an update path without
 * a schema; `modelClauses(model).pathMatcher` reads it by the model. `paths` that is no list, or one with holes, is a
 * `TypeError`.
 */
export function pathMatcher(paths: readonly (FieldPath | string)[], options: PathMatcherOptions = {}): PathMatcher {
	assertList(paths, { caller: 'pathMatcher', name: 'paths' });

	const targets = paths.map(entry => (typeof entry === 'string' ? parsePath(entry, 'update') : entry));
	const relations = accepted[options.relation ?? 'exact'];

	return {
		accepts: options.relation ?? 'exact',
		matches: path => targets.some(target => [...relate(path.segments, target.segments)].some(each => relations.includes(each))),
		paths: targets,
		relation: (path) => {
			let found: PathRelation | undefined;

			for (const target of targets) {
				const each = relate(path.segments, target.segments);

				if (each.has('exact')) return 'exact';
				found ??= each.has('within') ? 'within' : each.has('covers') ? 'covers' : undefined;
			}

			return found;
		}
	};
}

/** Every relation `path` may have to `target`, segment by segment: a `digits` segment on either side is skipped or matched. */
function relate(path: readonly Segment[], target: readonly Segment[]): Set<PathRelation> {
	const found = new Set<PathRelation>();
	const seen = new Set<number>();
	const width = target.length + 1;
	const stack: [number, number][] = [[0, 0]];

	while (stack.length > 0) {
		const [i, j] = stack.pop()!;
		const key = i * width + j;

		if (seen.has(key)) continue;
		seen.add(key);

		const left = path[i];
		const right = target[j];

		if (left === undefined && right === undefined) {
			found.add('exact');
		} else if (left === undefined) {
			found.add('covers');
			if (isSkipped(right!) || right!.kind === 'digits') stack.push([i, j + 1]);
		} else if (right === undefined) {
			found.add('within');
			if (isSkipped(left) || left.kind === 'digits') stack.push([i + 1, j]);
		} else {
			if (isSkipped(left) || left.kind === 'digits') stack.push([i + 1, j]);
			if (isSkipped(right) || right.kind === 'digits') stack.push([i, j + 1]);
			if (!isSkipped(left) && !isSkipped(right) && left.text === right.text) stack.push([i + 1, j + 1]);
		}
	}

	return found;
}
