/**
 * `mapPaths`: rename or move every path a filter, an update of operators or a projection reads or writes. Each returns
 * a new tree, sharing every node whose paths stay, and the same tree when no path changes.
 */
import type { FilterTree } from '../../filter/nodes.js';
import type { ProjectionTree } from '../../projection/nodes.js';
import type { UpdateTree } from '../../update/nodes.js';
import type { MapPathsOptions, Mapping, PathMap } from './shared.js';

import { kept } from '../../shared/brand.js';
import { optionsOf, readWith } from '../../shared/raw.js';
import { mapFilterTree } from './filter.js';
import { mapProjectionPaths } from './projection.js';
import { assertFollowed, refused } from './shared.js';
import { mapUpdatePaths } from './update.js';

export type { MapPathsOptions, PathMap, PathSite } from './shared.js';

/**
 * `tree` with each path `map` returns another for moved there, `map` given each path from the root: a filter's fields
 * (through logical arms, below element filters, a deferred clause's key whole) and the paths its `$expr` reads; an
 * update's paths, `$rename` targets, `$pull` conditions' and `$push` `$sort`s' fields, and its array filters' fields,
 * written as the lists they filter; a projection's paths (a nested entry whose leaves move written as dotted keys),
 * its `$elemMatch`es' fields and the paths its expressions read. A path below an array filter, an element filter or a
 * `$pull` must stay below it. A string `map` returns is read by the tree's schema, or by `options.resolve` for a move
 * into another one, which the tree is then read by. Refused (`TransformRefused`): a tree that reads a field by name only
 * (`$where`, `$jsonSchema`, `$getField` and its kin, a script), whatever moves, an identity map too; and a move a read
 * it can't rewrite would be left behind by (see `assertFollowed`): the row read whole, a value computed from it read
 * below a variable, a read below a variable the map doesn't move with its base (the map is offered each), a path
 * below one read whole moved out of its place; a pipeline, whose paths sit in expressions. As the parse refuses it:
 * two paths landing on one key, a path too long, a result the grammar's rules refuse.
 */
export function mapPaths<TTree extends FilterTree | ProjectionTree | UpdateTree>(tree: TTree, map: PathMap, options: MapPathsOptions = {}): TTree {
	const stored = optionsOf(tree);
	const mapping: Mapping = { map, moved: [], options: stored, reads: { computed: [], isByName: false, isWholeRow: false, offered: [], variables: new Map(), whole: [] }, resolve: options.resolve ?? stored.resolve };
	let next: TTree;

	switch (tree.kind) {
		case 'filter':
			next = mapFilterTree(tree, mapping);
			break;
		case 'projection':
			next = mapProjectionPaths(tree, mapping) as TTree;
			break;
		case 'update':
			if (tree.form === 'pipeline') throw refused('', 'mapPaths takes an update of operators; a pipeline\'s paths sit in expressions');
			next = mapUpdatePaths(tree, mapping) as TTree;
			break;
	}

	assertFollowed(mapping);
	if (next === tree) return tree;

	const result = kept(next, tree);

	return options.resolve ? readWith(result, { ...optionsOf(result), resolve: options.resolve }) : result;
}
