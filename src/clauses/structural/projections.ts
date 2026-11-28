/**
 * The projection algebra: merging two projections (a field either shows), narrowing one by another (a field both
 * show), removing fields from one, and a projection of paths. Each works on the projections' leaves, by path, with
 * mongod's rules: a projection keeps the fields it names or removes them, a path covers what lies below it, `_id`
 * shows unless `_id: 0` says otherwise, and `$meta` beats `1` at one path. A result mongod couldn't spell (keeping a
 * field but removing a field below it, say) is refused. Each returns the projection given when nothing changes.
 */
import type { ProjectionEntry, ProjectionTree } from '../projection/nodes.js';

import { ClauseError } from '../errors.js';
import { FieldPath, parsePath } from '../path.js';
import { parseProjectionTree } from '../projection/parse.js';
import { serializeProjection } from '../projection/serialize.js';
import { branded, kept } from '../shared/brand.js';
import { isPathUnder } from '../shared/objects.js';

/** A leaf of a projection: its path from the root, and its entry. */
interface Leaf {
	readonly entry: ProjectionEntry,
	readonly path: string
}

function flag(path: string, value: number, grammar: ProjectionTree['grammar']): ProjectionEntry {
	const parsed: FieldPath = parsePath(path, grammar === 'aggregation' ? 'expression' : 'projection');

	return { key: path, kind: 'flag', path: parsed, value };
}

/**
 * The leaves `requested` keeps that `allowed` keeps too, both keeping fields. A requested leaf at or below a path
 * `allowed` keeps whole stays; at a path `allowed` gives a spec (a `$slice`, an `$elemMatch`), `allowed`'s spec, or the
 * requested one where they're the same or `allowed`'s is `$meta`'s; below a spec, refused. A path `allowed` keeps
 * below a field `requested` keeps whole stays. A computed field is refused: what it reads, the narrowing can't see.
 */
function intersectionOf(requested: readonly Leaf[], allowed: readonly Leaf[]): Leaf[] {
	const kept: Leaf[] = [];

	for (const leaf of requested) {
		if (leaf.entry.kind === 'expression') throw new ClauseError('InvalidClause', leaf.path, `'${leaf.path}' is computed, and what it reads a narrowing can't hold back`);

		const at = allowed.find(other => other.path === leaf.path);
		const above = allowed.find(other => isPathUnder(other.path, leaf.path));

		if (at) {
			kept.push(isFlag(at.entry) || specOf(at.entry) === specOf(leaf.entry) ? leaf : isFlag(leaf.entry) ? at : refuse(leaf.path));
		} else if (above) {
			kept.push(isFlag(above.entry) ? leaf : refuse(leaf.path));
		}
	}

	for (const leaf of allowed) {
		if (requested.some(other => isPathUnder(other.path, leaf.path) && isFlag(other.entry))) kept.push(leaf);
	}

	return kept;
}

function isCovered(path: string, by: readonly string[]): boolean {
	return by.some(other => other === path || isPathUnder(other, path));
}

function isFlag(entry: ProjectionEntry): boolean {
	return entry.kind === 'flag';
}

/** Whether two projections show the same: one mode, `_id` alike, the same spec at each path (`1` and `true` alike). */
function isSame(projection: ProjectionTree, other: ProjectionTree): boolean {
	const form = (tree: ProjectionTree) => JSON.stringify([tree.mode, showsId(tree), leavesOf(tree).map(({ entry, path }) => [path, isFlag(entry) ? 'flag' : specOf(entry)]).sort()]);

	return form(projection) === form(other);
}

function leavesOf(projection: ProjectionTree): Leaf[] {
	const read = (entry: ProjectionEntry): Leaf[] => (entry.kind === 'nested' ? entry.entries.flatMap(read) : [{ entry, path: entry.path.raw }]);

	const leaves = projection.entries.flatMap(read);

	for (const { entry, path } of leaves) {
		// `_id` is read whole, shown or hidden: a part of it, or a spec at it, the algebra can't carry through.
		if ((path === '_id' && !isFlag(entry)) || path.startsWith('_id.')) throw new ClauseError('InvalidClause', path, 'The projection algebra reads _id as shown or hidden, not a part or a spec of it');
	}

	return leaves.filter(({ path }) => path !== '_id');
}

/**
 * `a` and `b` merged: a projection showing every field either shows. Both keep fields: the paths of both, `$meta`
 * beating `1`, a path covering what's below it. Both remove fields: what both remove. One of each: what the removing
 * one removes and the keeping one doesn't keep. `_id` shows if either shows it.
 */
export function mergeProjections(a: ProjectionTree, b: ProjectionTree): ProjectionTree {
	if (a.grammar !== b.grammar) throw new ClauseError('InvalidClause', '', 'A find\'s projection and a $project stage\'s merge only with their own kind');

	const isIdShown = showsId(a) || showsId(b);
	let merged: ProjectionTree;

	if (a.mode === 'inclusion' && b.mode === 'inclusion') {
		merged = projectionOf(unionOf(leavesOf(a), leavesOf(b)).map(({ entry }) => entry), 'inclusion', isIdShown, a.grammar);
	} else if (a.mode === 'exclusion' && b.mode === 'exclusion') {
		const left = removedOf(leavesOf(a));
		const right = removedOf(leavesOf(b));
		const both = outermost([...left.filter(path => isCovered(path, right)), ...right.filter(path => isCovered(path, left))]);

		merged = projectionOf(both.map(path => flag(path, 0, a.grammar)), 'exclusion', isIdShown, a.grammar);
	} else {
		const [keeping, removing] = a.mode === 'inclusion' ? [a, b] : [b, a];
		const kept = leavesOf(keeping).map(({ path }) => path);
		const removable = removedOf(leavesOf(removing));

		// The merge removes fields, so a spec the keeping one gives can't come through: a $slice or an $elemMatch at a
		// field the other shows whole is that field shown whole, but one at a removed field, a $meta or a computed
		// field, has nothing to say it.
		for (const { entry, path } of leavesOf(keeping)) {
			if (!isFlag(entry) && (entry.kind === 'meta' || entry.kind === 'expression' || isCovered(path, removable))) throw new ClauseError('InvalidClause', path, `A merge that removes fields can't carry the spec at '${path}'`);
		}

		const removed = removable.filter((path) => {
			if (isCovered(path, kept)) return false;
			if (kept.some(other => isPathUnder(path, other))) throw new ClauseError('InvalidClause', path, `A merge would remove '${path}' but keep a field below it`);

			return true;
		});

		merged = projectionOf(removed.map(path => flag(path, 0, a.grammar)), 'exclusion', isIdShown, a.grammar);
	}

	return isSame(merged, a) ? a : kept(merged, a, b);
}

/**
 * `requested` narrowed by `allowed`: a projection showing only the fields both show. Both keep fields: each path
 * `requested` keeps under one `allowed` keeps, and `allowed`'s paths below one `requested` keeps. Both remove: what
 * either removes. One of each: what the keeping one keeps and the other doesn't remove. `_id` shows only if both show
 * it. A narrowing that keeps no field is refused.
 */
export function narrowProjection(requested: ProjectionTree, allowed: ProjectionTree): ProjectionTree {
	if (requested.grammar !== allowed.grammar) throw new ClauseError('InvalidClause', '', 'A find\'s projection and a $project stage\'s narrow only with their own kind');

	const isIdShown = showsId(requested) && showsId(allowed);
	const grammar = requested.grammar;
	let narrowed: ProjectionTree;

	if (requested.mode === 'inclusion' && allowed.mode === 'inclusion') {
		const kept = intersectionOf(leavesOf(requested), leavesOf(allowed));

		narrowed = projectionOf(kept.map(({ entry }) => entry), 'inclusion', isIdShown, grammar);
	} else if (requested.mode === 'exclusion' && allowed.mode === 'exclusion') {
		narrowed = projectionOf(outermost([...removedOf(leavesOf(requested)), ...removedOf(leavesOf(allowed))]).map(path => flag(path, 0, grammar)), 'exclusion', isIdShown, grammar);
	} else {
		const [keeping, removing] = requested.mode === 'inclusion' ? [requested, allowed] : [allowed, requested];
		const removed = removedOf(leavesOf(removing));
		const kept = leavesOf(keeping).filter(({ entry, path }) => {
			if (keeping === requested && entry.kind === 'expression') throw new ClauseError('InvalidClause', path, `'${path}' is computed, and what it reads a narrowing can't hold back`);
			if (isCovered(path, removed)) return false;
			if (removed.some(other => isPathUnder(path, other))) throw new ClauseError('InvalidClause', path, `A narrowing would keep '${path}' but remove a field below it`);

			return true;
		});

		narrowed = projectionOf(kept.map(({ entry }) => entry), 'inclusion', isIdShown, grammar);
	}

	return isSame(narrowed, requested) ? requested : kept(narrowed, requested, allowed);
}

/** `paths` without those another of them covers. */
function outermost(paths: readonly string[]): string[] {
	return [...new Set(paths)].filter(path => !paths.some(other => other !== path && isPathUnder(other, path)));
}

/** A projection of `leaves` in `mode`, `_id` hidden by `_id: 0`; refused where no projection says that. */
function projectionOf(leaves: readonly ProjectionEntry[], mode: ProjectionTree['mode'], isIdShown: boolean, grammar: ProjectionTree['grammar']): ProjectionTree {
	// Keeping no field but `_id` is `{ _id: 1 }`; keeping none at all, no projection can say.
	if (mode === 'inclusion' && leaves.length === 0 && !isIdShown) throw new ClauseError('InvalidClause', '', 'The projection would keep no field, which a projection can\'t say');

	const id = !isIdShown ? [flag('_id', 0, grammar)] : mode === 'inclusion' && leaves.length === 0 ? [flag('_id', 1, grammar)] : [];
	const entries = [...id, ...leaves];

	const tree: ProjectionTree = { entries, grammar, kind: 'projection', mode };

	if (parseProjectionTree(serializeProjection(tree), { grammar }).mode === mode) return tree;

	// A `$slice`, `$elemMatch` or `$meta` alone keeps every field: `_id: 1` makes the projection keep only what it names.
	const pinned: ProjectionTree = { ...tree, entries: [flag('_id', 1, grammar), ...leaves] };

	if (mode === 'inclusion' && isIdShown && parseProjectionTree(serializeProjection(pinned), { grammar }).mode === mode) return pinned;

	throw new ClauseError('InvalidClause', '', `The ${mode} the projections make is one no projection can say`);
}

/** A projection keeping `paths` (a find's, or with `grammar: 'aggregation'` a `$project` stage's). */
export function projectionOfPaths(paths: readonly (FieldPath | string)[], options: { grammar?: ProjectionTree['grammar'] } = {}): ProjectionTree {
	const grammar = options.grammar ?? 'find';

	return branded(projectionOf(outermost(paths.map(path => (typeof path === 'string' ? path : path.raw))).map(path => flag(path, 1, grammar)), 'inclusion', true, grammar));
}

function refuse(path: string): never {
	throw new ClauseError('InvalidClause', path, `The projections give '${path}' specs a narrowing can't combine`);
}

/** The paths an exclusion removes. */
function removedOf(leaves: readonly Leaf[]): string[] {
	for (const { entry, path } of leaves) {
		if (!isFlag(entry)) throw new ClauseError('InvalidClause', path, `The projection's spec at '${path}' can't be carried through an exclusion`);
	}

	return leaves.map(({ path }) => path);
}

/**
 * `projection` with the fields at `paths` shown no more: a keeping projection drops what it keeps at or below them (a
 * path it keeps above one is refused: it can't keep a field but not what's below it); a removing one removes them too.
 * `_id` among `paths` hides `_id`.
 */
export function removeFromProjection(projection: ProjectionTree, paths: readonly (FieldPath | string)[]): ProjectionTree {
	const removed = paths.map(path => (typeof path === 'string' ? path : path.raw));
	const isIdShown = showsId(projection) && !removed.includes('_id');
	const fields = removed.filter(path => path !== '_id');
	const leaves = leavesOf(projection);
	let next: ProjectionTree;

	if (projection.mode === 'inclusion') {
		const kept = leaves.filter(({ path }) => {
			if (isCovered(path, fields)) return false;
			if (fields.some(other => isPathUnder(path, other))) throw new ClauseError('InvalidClause', path, `The projection keeps '${path}' whole, so a field below it can't be removed`);

			return true;
		});

		next = projectionOf(kept.map(({ entry }) => entry), 'inclusion', isIdShown, projection.grammar);
	} else {
		const all = outermost([...removedOf(leaves), ...fields]);

		next = projectionOf(all.map(path => flag(path, 0, projection.grammar)), 'exclusion', isIdShown, projection.grammar);
	}

	return isSame(next, projection) ? projection : kept(next, projection);
}

/** Whether `projection` shows `_id`: unless an `_id` entry removes it. */
function showsId(projection: ProjectionTree): boolean {
	const id = projection.entries.find(({ path }) => path.raw === '_id');

	return id === undefined || !(id.kind === 'flag' && !id.value);
}

function specOf(entry: ProjectionEntry): string {
	return JSON.stringify(serializeProjection({ entries: [entry], grammar: 'find', kind: 'projection', mode: 'inclusion' }));
}

/**
 * The leaves of `a` and `b` that show, one per path. At one path: `1` and a `$slice` or `$elemMatch` give the whole
 * field (`1`); `$meta` beats `1` (it writes the path); two other specs are refused unless they're the same. A path
 * covers what lies below it where it shows the whole field; below one with a spec, a leaf is refused.
 */
function unionOf(a: readonly Leaf[], b: readonly Leaf[]): Leaf[] {
	const byPath = new Map<string, Leaf>();

	for (const leaf of [...a, ...b]) {
		const earlier = byPath.get(leaf.path);

		if (!earlier) {
			byPath.set(leaf.path, leaf);
		} else if (isFlag(earlier.entry) || isFlag(leaf.entry)) {
			const [field, spec] = isFlag(earlier.entry) ? [earlier, leaf] : [leaf, earlier];

			if (spec.entry.kind === 'expression') throw new ClauseError('InvalidClause', leaf.path, `The projections give '${leaf.path}' both its stored value and a computed one`);
			byPath.set(leaf.path, spec.entry.kind === 'meta' ? spec : field);
		} else if (specOf(earlier.entry) !== specOf(leaf.entry)) {
			throw new ClauseError('InvalidClause', leaf.path, `The projections give '${leaf.path}' two different specs`);
		}
	}

	const leaves = [...byPath.values()];

	return leaves.filter(({ path }) => {
		const above = leaves.find(other => isPathUnder(other.path, path));

		if (!above) return true;
		if (!isFlag(above.entry)) throw new ClauseError('InvalidClause', path, `'${path}' sits below '${above.path}', whose spec leaves no room for it`);

		return false;
	});
}
