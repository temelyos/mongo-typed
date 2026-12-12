/**
 * The projection algebra: merging two projections (a field either shows), narrowing one by another (a field both
 * show), removing fields from one, and a projection of paths. Each works on the projections' leaves, by path, with
 * mongod's rules: a projection keeps the fields it names or removes them, a path covers what lies below it, `_id`
 * shows unless `_id: 0` says otherwise, `$meta` beats `1` at one path, and a positional `a.$` is a spec at `a` (the
 * element a query matched), covering what lies below `a`. A result mongod couldn't spell (keeping a field but removing a
 * field below it, say) is refused (`TransformRefused`). Each returns the projection given when nothing changes.
 */
import type { ProjectionEntry, ProjectionTree } from '../projection/nodes.js';

import { ClauseError } from '../errors.js';
import { serializeExpression } from '../expression/serialize.js';
import { FieldPath, parsePath, SegmentResolver } from '../path.js';
import { assertNoCollision, assertPositional, assertStageFieldPath, collisionPathOf, ModeLeaf, projectionMode } from '../projection/parse.js';
import { serializeProjection } from '../projection/serialize.js';
import { isSameSent } from '../same-value.js';
import { assertTree, finished, kept } from '../shared/brand.js';
import { PathTrie } from '../shared/path-trie.js';
import { optionsOf, parsedFrom, sourceOf } from '../shared/raw.js';

/** A leaf of a projection: its path from the root (a positional `a.$`'s, `a`), and its entry, keyed from the root. */
interface Leaf {
	readonly entry: ProjectionEntry,
	readonly path: string
}

/** How a projection the algebra writes is read: its grammar, and the schema its operands were read by. */
interface Reading {
	readonly grammar: ProjectionTree['grammar'],
	readonly resolve?: SegmentResolver | undefined
}

/** The nearest path above `path` that `paths` holds: a walk up `path`, never of every path held. */
function aboveIn(paths: { has(path: string): boolean }, path: string): string | undefined {
	for (let end = path.lastIndexOf('.'); end > 0; end = path.lastIndexOf('.', end - 1)) {
		const above = path.slice(0, end);

		if (paths.has(above)) return above;
	}

	return path !== '' && paths.has('') ? '' : undefined;
}

/** Every path above one of `paths`. */
function ancestorsOf(paths: Iterable<string>): Set<string> {
	const ancestors = new Set<string>();

	for (const path of paths) {
		for (let end = path.lastIndexOf('.'); end > 0; end = path.lastIndexOf('.', end - 1)) {
			const above = path.slice(0, end);

			// A path already here brought those above it.
			if (ancestors.has(above)) break;
			ancestors.add(above);
		}
	}

	return ancestors;
}

function byPathOf(leaves: readonly Leaf[]): Map<string, Leaf> {
	return new Map(leaves.map(leaf => [leaf.path, leaf]));
}

function flag(path: string, value: number, reading: Reading): ProjectionEntry {
	const isStage = reading.grammar === 'aggregation';
	const parsed: FieldPath = parsePath(path, isStage ? 'expression' : 'projection', { resolve: reading.resolve });

	if (isStage) assertStageFieldPath('$project', path);

	return { key: path, kind: 'flag', path: parsed, value };
}

/** A flag of `value` at each of `paths`, some of them a caller's: refused where two collide, a positional one's array included. */
function flagsOf(paths: readonly string[], value: number, reading: Reading): ProjectionEntry[] {
	const collisions = new PathTrie();

	return paths.map((path) => {
		const entry = flag(path, value, reading);
		const field = collisionPathOf(entry.path);

		assertNoCollision(reading.grammar === 'aggregation' ? 'Invalid $project :: caused by :: ' : '', collisions, field);
		collisions.add(field);

		return entry;
	});
}

/**
 * The leaves `requested` keeps that `allowed` keeps too, both keeping fields. A requested leaf at or below a path
 * `allowed` keeps whole stays; at a path `allowed` gives a spec (a `$slice`, an `$elemMatch`), `allowed`'s spec, or the
 * requested one where they're the same or `allowed`'s is `$meta`'s; below a spec, refused. A path `allowed` keeps
 * below a field `requested` keeps whole stays. A computed field is refused: what it reads, the narrowing can't see.
 */
function intersectionOf(requested: readonly Leaf[], allowed: readonly Leaf[]): Leaf[] {
	const kept: Leaf[] = [];
	const allowedAt = byPathOf(allowed);
	const requestedAt = byPathOf(requested);

	for (const leaf of requested) {
		if (leaf.entry.kind === 'expression') throw new ClauseError('TransformRefused', leaf.path, `'${leaf.path}' is computed, and what it reads a narrowing can't hold back`);

		const at = allowedAt.get(leaf.path);
		const above = leafAbove(allowedAt, leaf.path);

		if (at) {
			kept.push(isFlag(at.entry) || isSameSpec(at.entry, leaf.entry) ? leaf : isFlag(leaf.entry) ? at : refuse(leaf.path));
		} else if (above) {
			kept.push(isFlag(above.entry) ? leaf : refuse(leaf.path));
		}
	}

	for (const leaf of allowed) {
		const owner = leafAbove(requestedAt, leaf.path);

		// Below a field `requested` keeps whole, `allowed`'s narrower path stays; below a spec (an element, a slice), no path says what's left.
		if (owner) kept.push(isFlag(owner.entry) ? leaf : refuse(leaf.path));
	}

	return kept;
}

function isCovered(path: string, by: ReadonlySet<string>): boolean {
	return by.has(path) || aboveIn(by, path) !== undefined;
}

/** Whether `entry` keeps or removes its field whole: a flag, a positional `a.$` aside, which keeps one element. */
function isFlag(entry: ProjectionEntry): boolean {
	return entry.kind === 'flag' && entry.path.segments.at(-1)?.kind !== 'positional';
}

/** Whether two projections show the same: one mode, `_id` alike, the same spec at each path (`1` and `true` alike). */
function isSame(projection: ProjectionTree, other: ProjectionTree): boolean {
	const leaves = leavesOf(projection);
	const others = byPathOf(leavesOf(other));

	return projection.mode === other.mode && showsId(projection) === showsId(other) && leaves.length === others.size && leaves.every(({ entry, path }) => {
		const same = others.get(path);

		return same !== undefined && (isFlag(entry) ? isFlag(same.entry) : !isFlag(same.entry) && isSameSpec(entry, same.entry));
	});
}

/** Whether two entries give mongod one spec: as the driver sends each, `undefined` as null, BSON values by type and value. */
function isSameSpec(a: ProjectionEntry, b: ProjectionEntry): boolean {
	return isSameSent(specOf(a), specOf(b));
}

function leafAbove(leaves: ReadonlyMap<string, Leaf>, path: string): Leaf | undefined {
	const above = aboveIn(leaves, path);

	return above === undefined ? undefined : leaves.get(above);
}

function leavesOf(projection: ProjectionTree): Leaf[] {
	const read = (entry: ProjectionEntry): Leaf[] => (entry.kind === 'nested' ? entry.entries.flatMap(read) : [{ entry: rooted(entry), path: collisionPathOf(entry.path) }]);

	const leaves = projection.entries.flatMap(read);

	for (const { entry, path } of leaves) {
		// `_id` is read whole, shown or hidden: a part of it, or a spec at it, the algebra can't carry through.
		if ((path === '_id' && !isFlag(entry)) || path.startsWith('_id.')) throw new ClauseError('TransformRefused', path, 'The projection algebra reads _id as shown or hidden, not a part or a spec of it');
	}

	return leaves.filter(({ path }) => path !== '_id');
}

/**
 * `a` and `b` merged: a projection showing every field either shows. Both keep fields: the paths of both, `$meta`
 * beating `1`, a path covering what's below it. Both remove fields: what both remove. One of each: what the removing
 * one removes and the keeping one doesn't keep. `_id` shows if either shows it.
 */
export function mergeProjections(a: ProjectionTree, b: ProjectionTree): ProjectionTree {
	assertTree('mergeProjections', a, 'projection');
	assertTree('mergeProjections', b, 'projection');

	if (a.grammar !== b.grammar) throw new ClauseError('TransformRefused', '', 'A find\'s projection and a $project stage\'s merge only with their own kind');

	const isIdShown = showsId(a) || showsId(b);
	const reading: Reading = { grammar: a.grammar, resolve: optionsOf(a).resolve };
	let merged: ProjectionTree;

	if (a.mode === 'inclusion' && b.mode === 'inclusion') {
		merged = projectionOf(unionOf(leavesOf(a), leavesOf(b)).map(({ entry }) => entry), 'inclusion', isIdShown, reading);
	} else if (a.mode === 'exclusion' && b.mode === 'exclusion') {
		const left = new Set(removedOf(leavesOf(a)));
		const right = new Set(removedOf(leavesOf(b)));
		const both = outermost([...[...left].filter(path => isCovered(path, right)), ...[...right].filter(path => isCovered(path, left))]);

		merged = projectionOf(both.map(path => flag(path, 0, reading)), 'exclusion', isIdShown, reading);
	} else {
		const [keeping, removing] = a.mode === 'inclusion' ? [a, b] : [b, a];
		const leaves = leavesOf(keeping);
		const kept = new Set(leaves.map(({ path }) => path));
		const aboveKept = ancestorsOf(kept);
		const removable = new Set(removedOf(leavesOf(removing)));
		const aboveRemovable = ancestorsOf(removable);

		// The merge removes fields, so a spec the keeping one gives can't come through: a $slice, an $elemMatch or a
		// positional at a field the other shows whole is that field shown whole, but one at a field removed, or with a
		// field below it removed, a $meta or a computed field, has nothing to say it.
		for (const { entry, path } of leaves) {
			if (!isFlag(entry) && (entry.kind === 'meta' || entry.kind === 'expression' || isCovered(path, removable) || aboveRemovable.has(path))) throw new ClauseError('TransformRefused', path, `A merge that removes fields can't carry the spec at '${path}'`);
		}

		const removed = [...removable].filter((path) => {
			if (isCovered(path, kept)) return false;
			if (aboveKept.has(path)) throw new ClauseError('TransformRefused', path, `A merge would remove '${path}' but keep a field below it`);

			return true;
		});

		merged = projectionOf(removed.map(path => flag(path, 0, reading)), 'exclusion', isIdShown, reading);
	}

	return isSame(merged, a) ? a : kept(merged, a, b);
}

/**
 * The mode mongod reads `entries` in. They come from parsed projections, at paths that don't collide, so nothing else of
 * them needs reading again: only what depends on which sit together, the mode and what a positional `.$` sits beside.
 */
function modeOf(entries: readonly ProjectionEntry[], grammar: ProjectionTree['grammar']): ProjectionTree['mode'] {
	const leaves = entries.map((entry): ModeLeaf & { entry: ProjectionEntry } => ({
		entry,
		given: entry.kind === 'expression' ? serializeExpression(entry.expression) : undefined,
		path: entry.path,
		role: entry.kind === 'flag' ? (entry.value ? 'included' : 'excluded') : entry.kind === 'expression' ? 'computed' : 'neutral'
	}));

	if (grammar === 'find') assertPositional(leaves);
	else if (leaves.length === 0) throw new ClauseError('InvalidClause', '', 'Invalid $project :: caused by :: projection specification must have at least one field');

	return projectionMode(leaves, grammar === 'aggregation');
}

/**
 * `requested` narrowed by `allowed`: a projection showing only the fields both show. Both keep fields: each path
 * `requested` keeps under one `allowed` keeps, and `allowed`'s paths below one `requested` keeps. Both remove: what
 * either removes. One of each: what the keeping one keeps and the other doesn't remove. `_id` shows only if both show
 * it. A narrowing that keeps no field is refused.
 */
export function narrowProjection(requested: ProjectionTree, allowed: ProjectionTree): ProjectionTree {
	assertTree('narrowProjection', requested, 'projection');
	assertTree('narrowProjection', allowed, 'projection');

	if (requested.grammar !== allowed.grammar) throw new ClauseError('TransformRefused', '', 'A find\'s projection and a $project stage\'s narrow only with their own kind');

	const isIdShown = showsId(requested) && showsId(allowed);
	const grammar: Reading = { grammar: requested.grammar, resolve: optionsOf(requested).resolve };
	let narrowed: ProjectionTree;

	if (requested.mode === 'inclusion' && allowed.mode === 'inclusion') {
		const kept = intersectionOf(leavesOf(requested), leavesOf(allowed));

		narrowed = projectionOf(kept.map(({ entry }) => entry), 'inclusion', isIdShown, grammar);
	} else if (requested.mode === 'exclusion' && allowed.mode === 'exclusion') {
		narrowed = projectionOf(outermost([...removedOf(leavesOf(requested)), ...removedOf(leavesOf(allowed))]).map(path => flag(path, 0, grammar)), 'exclusion', isIdShown, grammar);
	} else {
		const [keeping, removing] = requested.mode === 'inclusion' ? [requested, allowed] : [allowed, requested];
		const removed = new Set(removedOf(leavesOf(removing)));
		const aboveRemoved = ancestorsOf(removed);
		const kept = leavesOf(keeping).filter(({ entry, path }) => {
			if (keeping === requested && entry.kind === 'expression') throw new ClauseError('TransformRefused', path, `'${path}' is computed, and what it reads a narrowing can't hold back`);
			if (isCovered(path, removed)) return false;
			if (aboveRemoved.has(path)) throw new ClauseError('TransformRefused', path, `A narrowing would keep '${path}' but remove a field below it`);

			return true;
		});

		narrowed = projectionOf(kept.map(({ entry }) => entry), 'inclusion', isIdShown, grammar);
	}

	return isSame(narrowed, requested) ? requested : kept(narrowed, requested, allowed);
}

/** `paths` without those another of them covers. */
function outermost(paths: readonly string[]): string[] {
	const distinct = new Set(paths);

	return [...distinct].filter(path => aboveIn(distinct, path) === undefined);
}

/** A projection of `leaves` in `mode`, `_id` hidden by `_id: 0`; refused where no projection says that. */
function projectionOf(leaves: readonly ProjectionEntry[], mode: ProjectionTree['mode'], isIdShown: boolean, reading: Reading): ProjectionTree {
	const { grammar } = reading;

	// Keeping no field but `_id` is `{ _id: 1 }`; keeping none at all, no projection can say.
	if (mode === 'inclusion' && leaves.length === 0 && !isIdShown) throw new ClauseError('TransformRefused', '', 'The projection would keep no field, which a projection can\'t say');

	const id = !isIdShown ? [flag('_id', 0, reading)] : mode === 'inclusion' && leaves.length === 0 ? [flag('_id', 1, reading)] : [];
	const entries = [...id, ...leaves];

	const tree: ProjectionTree = { entries, grammar, kind: 'projection', mode };

	if (modeOf(entries, grammar) === mode) return tree;

	// A `$slice`, `$elemMatch` or `$meta` alone keeps every field: `_id: 1` makes the projection keep only what it names.
	const pinned: ProjectionTree = { ...tree, entries: [flag('_id', 1, reading), ...leaves] };

	if (mode === 'inclusion' && isIdShown && modeOf(pinned.entries, grammar) === mode) return pinned;

	throw new ClauseError('TransformRefused', '', `The ${mode} the projections make is one no projection can say`);
}

/** A projection keeping `paths` (a find's, or with `grammar: 'aggregation'` a `$project` stage's). */
export function projectionOfPaths(paths: readonly (FieldPath | string)[], options: { grammar?: ProjectionTree['grammar'], resolve?: SegmentResolver } = {}): ProjectionTree {
	const reading: Reading = { grammar: options.grammar ?? 'find', resolve: options.resolve };
	const tree = projectionOf(flagsOf(outermost(paths.map(path => (typeof path === 'string' ? path : path.raw))), 1, reading), 'inclusion', true, reading);

	return finished(tree, options.resolve ? { resolve: options.resolve } : {});
}

function refuse(path: string): never {
	throw new ClauseError('TransformRefused', path, `The projections give '${path}' specs a narrowing can't combine`);
}

/** The paths an exclusion removes. */
function removedOf(leaves: readonly Leaf[]): string[] {
	for (const { entry, path } of leaves) {
		if (!isFlag(entry)) throw new ClauseError('TransformRefused', path, `The projection's spec at '${path}' can't be carried through an exclusion`);
	}

	return leaves.map(({ path }) => path);
}

/**
 * `projection` with the fields at `paths` shown no more: a keeping projection drops what it keeps at or below them (a
 * path it keeps above one is refused: it can't keep a field but not what's below it); a removing one removes them too.
 * `_id` among `paths` hides `_id`.
 */
export function removeFromProjection(projection: ProjectionTree, paths: readonly (FieldPath | string)[]): ProjectionTree {
	assertTree('removeFromProjection', projection, 'projection');

	const removed = paths.map(path => (typeof path === 'string' ? path : path.raw));
	const isIdShown = showsId(projection) && !removed.includes('_id');
	const fields = new Set(removed.filter(path => path !== '_id'));
	const leaves = leavesOf(projection);
	const reading: Reading = { grammar: projection.grammar, resolve: optionsOf(projection).resolve };
	let next: ProjectionTree;

	if (projection.mode === 'inclusion') {
		const aboveFields = ancestorsOf(fields);
		const kept = leaves.filter(({ path }) => {
			if (isCovered(path, fields)) return false;
			if (aboveFields.has(path)) throw new ClauseError('TransformRefused', path, `The projection keeps '${path}' whole, so a field below it can't be removed`);

			return true;
		});

		next = projectionOf(kept.map(({ entry }) => entry), 'inclusion', isIdShown, reading);
	} else {
		const all = outermost([...removedOf(leaves), ...fields]);

		next = projectionOf(flagsOf(all, 0, reading), 'exclusion', isIdShown, reading);
	}

	return isSame(next, projection) ? projection : kept(next, projection);
}

/** `entry` as a projection's top level holds it: one read inside a nested object, keyed by its whole path. */
function rooted(entry: ProjectionEntry): ProjectionEntry {
	return entry.key === entry.path.raw ? entry : parsedFrom({ ...entry, key: entry.path.raw }, sourceOf(entry));
}

/** Whether `projection` shows `_id`: unless an `_id` entry removes it. */
function showsId(projection: ProjectionTree): boolean {
	const id = projection.entries.find(({ path }) => path.raw === '_id');

	return id === undefined || !(id.kind === 'flag' && !id.value);
}

function specOf(entry: ProjectionEntry): unknown {
	return serializeProjection({ entries: [entry], grammar: 'find', kind: 'projection', mode: 'inclusion' });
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

			if (spec.entry.kind === 'expression') throw new ClauseError('TransformRefused', leaf.path, `The projections give '${leaf.path}' both its stored value and a computed one`);
			byPath.set(leaf.path, spec.entry.kind === 'meta' ? spec : field);
		} else if (!isSameSpec(earlier.entry, leaf.entry)) {
			throw new ClauseError('TransformRefused', leaf.path, `The projections give '${leaf.path}' two different specs`);
		}
	}

	return [...byPath.values()].filter(({ path }) => {
		const above = leafAbove(byPath, path);

		if (!above) return true;
		if (!isFlag(above.entry)) throw new ClauseError('TransformRefused', path, `'${path}' sits below '${above.path}', whose spec leaves no room for it`);

		return false;
	});
}
