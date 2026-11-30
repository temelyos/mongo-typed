/**
 * `mapPaths`: rename every path a filter, an update of operators or a projection reads or writes, by a list of prefix
 * renames. Each returns a new tree, sharing every node whose paths stay, and the same tree when no path changes.
 */
import type { FilterTree } from '../../filter/nodes.js';
import type { ProjectionTree } from '../../projection/nodes.js';
import type { UpdateTree } from '../../update/nodes.js';
import type { MapPathsOptions, Mapping, PathRename } from './shared.js';

import { assertTree, kept } from '../../shared/brand.js';
import { optionsOf, readWith } from '../../shared/raw.js';
import { assertList } from '../../shared/walk.js';
import { mapFilterTree } from './filter.js';
import { mapProjectionPaths } from './projection.js';
import { assertFollowed, assertRenames, refused } from './shared.js';
import { mapUpdatePaths } from './update.js';

export type { MapPathsOptions, PathRename } from './shared.js';

/**
 * `tree` with each rename applied: `from` and every path below it moved to `to` (`from: ''` prefixes the whole row),
 * positional and index segments kept in place (see `renamedIn`). Renamed: a filter's fields (through logical arms,
 * below element filters, a deferred clause's key whole) and the plain references its `$expr` reads; an update's
 * paths, `$rename` targets, `$pull` conditions' and `$push` `$sort`s' fields, and its array filters' fields, read as
 * the lists they filter; a projection's paths (`_id` shown or hidden as before, at its new place), its `$elemMatch`es'
 * fields and the plain references its expressions read. A renamed path is read by the tree's schema, or by
 * `options.resolve` for a move into another one, which the tree is then read by. Refused (`TransformRefused`): renames
 * naming no field, or overlapping (see `assertRenames`); a read no rewrite reaches that a rename would leave behind, or
 * data moved onto or out of a path that stays (see `assertFollowed`); a pipeline, whose paths sit in expressions. As
 * the parse refuses it: two paths landing on one key, a path too long, a result the grammar's rules refuse. `renames`
 * that is no list is a `TypeError`.
 */
export function mapPaths<TFilter extends FilterTree>(filter: TFilter, renames: readonly PathRename[], options?: MapPathsOptions): TFilter;
export function mapPaths(projection: ProjectionTree, renames: readonly PathRename[], options?: MapPathsOptions): ProjectionTree;
export function mapPaths<TUpdate extends UpdateTree>(update: TUpdate, renames: readonly PathRename[], options?: MapPathsOptions): TUpdate;
export function mapPaths(tree: FilterTree | ProjectionTree | UpdateTree, renames: readonly PathRename[], options?: MapPathsOptions): FilterTree | ProjectionTree | UpdateTree;
export function mapPaths(tree: FilterTree | ProjectionTree | UpdateTree, renames: readonly PathRename[], options: MapPathsOptions = {}): FilterTree | ProjectionTree | UpdateTree {
	assertTree('mapPaths', tree, 'filter', 'projection', 'update');
	assertList(renames, { caller: 'mapPaths', name: 'renames' });

	if (renames.length === 0) return tree;

	const stored = optionsOf(tree);
	const mapping: Mapping = { options: stored, reads: { relative: [], touched: [] }, renames, resolve: options.resolve ?? stored.resolve };
	let next: FilterTree | ProjectionTree | UpdateTree;

	assertRenames(mapping);

	switch (tree.kind) {
		case 'filter':
			next = mapFilterTree(tree, mapping);
			break;
		case 'projection':
			next = mapProjectionPaths(tree, mapping);
			break;
		case 'update':
			if (tree.form === 'pipeline') throw refused('', 'mapPaths takes an update of operators; a pipeline\'s paths sit in expressions');
			next = mapUpdatePaths(tree, mapping);
			break;
	}

	assertFollowed(mapping);
	if (next === tree) return tree;

	const result = kept(next, tree);

	return options.resolve ? readWith(result, { ...optionsOf(result), resolve: options.resolve }) : result;
}
