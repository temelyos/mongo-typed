/**
 * `mapPaths`: rename or move the paths of a filter, an update of operators or a projection. Each returns a new tree,
 * sharing every node whose path stays, and the same tree when no path changes.
 */
import type { FilterTree } from '../filter/nodes.js';
import type { ProjectionEntry, ProjectionTree } from '../projection/nodes.js';
import type { ArrayFilterEntry, OperatorUpdateTree, UpdateClause, UpdateTree } from '../update/nodes.js';

import { ClauseError } from '../errors.js';
import { FieldPath, parsePath, PathGrammar } from '../path.js';
import { parseProjectionTree } from '../projection/parse.js';
import { serializeProjection } from '../projection/serialize.js';
import { kept } from '../shared/brand.js';
import { mapList } from '../shared/walk.js';
import { checkedFilter, walkFilter, walkInner } from './filters.js';
import { checkedUpdate } from './updates.js';

/** What a map returns: a path, written or parsed, or `undefined` to keep the one given. */
export type PathMap = (path: FieldPath, site: PathSite) => FieldPath | string | undefined;

/** Where a path a {@link mapPaths} map is given sits. */
export interface PathSite {
	/** The array path an element filter sits below: the path given is relative to it, and so is the one returned. */
	readonly base?: FieldPath,
	readonly grammar: 'filter' | 'projection' | 'update',
	/** `field` a filter's field, `entry` an update's path, `renameTarget` a `$rename`'s target, `arrayFilter` an array filter's field, as written there: from its identifier (`e.qty`), which a map keeps. */
	readonly role: 'arrayFilter' | 'entry' | 'field' | 'renameTarget'
}

function mapFilterPaths<TFilter extends FilterTree>(filter: TFilter, map: PathMap, role: 'arrayFilter' | 'field'): TFilter {
	return walkFilter(filter, (clause, site) => {
		if (clause.kind !== 'field') return undefined;

		const path = mapped(map, clause.path, { ...(site.base && { base: site.base }), grammar: 'filter', role }, role === 'arrayFilter' ? 'arrayFilter' : 'filter');

		if (path === clause.path) return undefined;

		// The clause's own element filters are walked too, below its new path.
		return [walkInner({ ...clause, path }, (inner, innerSite) => {
			if (inner.kind !== 'field') return undefined;

			const innerPath = mapped(map, inner.path, { ...(innerSite.base && { base: innerSite.base }), grammar: 'filter', role }, 'filter');

			return innerPath === inner.path ? undefined : [{ ...inner, path: innerPath }];
		}, site.context, site.base) ?? { ...clause, path }];
	});
}

/**
 * `tree` with each path `map` returns another for moved there: a filter's fields (through logical arms, and below an
 * element filter's array, relative to it), an update's paths and `$rename` targets and its array filters' fields, a
 * projection's paths (a nested entry whose leaves move written as dotted keys). A path `map` returns as a string is
 * read in the tree's grammar. Refused where two paths would land on one key, or the result wouldn't parse. A pipeline
 * update is refused: its paths sit in expressions.
 */
export function mapPaths<TTree extends FilterTree | ProjectionTree | UpdateTree>(tree: TTree, map: PathMap): TTree {
	switch (tree.kind) {
		case 'filter': {
			const next = mapFilterPaths(tree, map, 'field');

			return (next === tree ? tree : kept(checkedFilter(next), tree)) as TTree;
		}
		case 'projection': return kept(mapProjectionPaths(tree, map), tree) as TTree;
		case 'update':
			if (tree.form === 'pipeline') throw new ClauseError('InvalidClause', '', 'mapPaths takes an update of operators; a pipeline\'s paths sit in expressions');
			return kept(mapUpdatePaths(tree, map), tree) as TTree;
	}
}

/** `map`'s path for `path`, read in `grammar`; the same path where `map` keeps it. */
function mapped(map: PathMap, path: FieldPath, site: PathSite, grammar: PathGrammar): FieldPath {
	const next = map(path, site);

	if (next === undefined) return path;

	const parsed = typeof next === 'string' ? parsePath(next, grammar) : next;

	return parsed.raw === path.raw ? path : parsed;
}

function mapProjectionPaths(projection: ProjectionTree, map: PathMap): ProjectionTree {
	const leaves = (entry: ProjectionEntry): ProjectionEntry[] => (entry.kind === 'nested' ? entry.entries.flatMap(leaves) : [entry]);
	const entries = projection.entries.flatMap((entry) => {
		const each = leaves(entry);
		const paths = each.map(leaf => mapped(map, leaf.path, { grammar: 'projection', role: 'field' }, projection.grammar === 'aggregation' ? 'expression' : 'projection'));

		if (paths.every((path, index) => path === each[index]!.path)) return [entry];

		// A nested entry whose leaves move is written as dotted keys, one per leaf.
		return each.map((leaf, index) => ({ ...leaf, key: paths[index]!.raw, path: paths[index]! }));
	});

	if (entries.length === projection.entries.length && entries.every((entry, index) => entry === projection.entries[index])) return projection;

	const keys = new Set<string>();

	for (const { key } of entries) {
		if (keys.has(key)) throw new ClauseError('PathConflict', key, `The projection would name '${key}' twice`);
		keys.add(key);
	}

	const next = { ...projection, entries };

	parseProjectionTree(serializeProjection(next), { grammar: projection.grammar });

	return next;
}

function mapUpdatePaths<TUpdate extends OperatorUpdateTree>(update: TUpdate, map: PathMap): TUpdate {
	const clauses = mapList(update.clauses, (clause): UpdateClause => {
		const entries = mapList(clause.entries, (entry) => {
			const path = mapped(map, entry.path, { grammar: 'update', role: 'entry' }, 'update');
			const to = entry.op === '$rename' ? mapped(map, entry.to, { grammar: 'update', role: 'renameTarget' }, 'update') : undefined;

			if (path === entry.path && (entry.op !== '$rename' || to === entry.to)) return entry;

			return entry.op === '$rename' ? { ...entry, path, to: to! } : { ...entry, path };
		});

		if (entries === clause.entries) return clause;

		const keys = new Set<string>();

		for (const { path } of entries) {
			if (keys.has(path.raw)) throw new ClauseError('PathConflict', path.raw, `The update would name '${path.raw}' twice in ${clause.op}`);
			keys.add(path.raw);
		}

		return { entries, op: clause.op };
	});
	const arrayFilters = mapList(update.arrayFilters, (entry): ArrayFilterEntry => {
		if ('kind' in entry) return entry;

		const filter = mapFilterPaths(entry.filter, map, 'arrayFilter');

		return filter === entry.filter ? entry : { ...entry, filter };
	});

	if (clauses === update.clauses && arrayFilters === update.arrayFilters) return update;

	return checkedUpdate({ ...update, arrayFilters, clauses });
}
