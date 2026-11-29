import type { ExpressionReads } from '../expression/reads.js';
import type { FieldPath } from '../path.js';
import type { ProjectionTree } from './nodes.js';

import { readsOf } from '../expression/reads.js';
import { assertTree } from '../shared/brand.js';
import { projectionLeaves } from '../update/constants.js';

/** A field a projection computes, and what its expression reads of the row. */
export interface ProjectionRead {
	/** The field it computes, from the projection's root. */
	path: FieldPath,
	/** What its expression reads, as `reads` would tell of it: the expression is a node of the tree, which `reads` refuses. */
	reads: ExpressionReads
}

/**
 * What each field `projection` computes reads (an aggregation expression: `{ total: { $add: ['$a', 1] } }`, `t:
 * '$x.y'`), in order, nested fields at their full path. A field kept, removed, sliced or matched (`1`, `0`, `$slice`,
 * `$elemMatch`, `$meta`) computes nothing, and is not listed.
 */
export function projectionReads(projection: ProjectionTree): ProjectionRead[] {
	assertTree('projectionReads', projection, 'projection');

	return projectionLeaves(projection.entries).flatMap(entry => (entry.kind === 'expression' ? [{ path: entry.path, reads: readsOf(entry.expression) }] : []));
}
