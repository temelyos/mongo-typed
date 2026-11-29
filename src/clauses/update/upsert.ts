import type { OperatorUpdateTree } from './nodes.js';

import { assertRowLevels, valueDepth } from '../shared/walk.js';
import { storedValuesOf } from './queries.js';

/**
 * Refuses an operator update whose upserted row would nest past a document's depth, as mongod does: each path it
 * stores at, with the value it stores there (a given value's levels, a computed one's none of its own), and a level
 * more for the list `$push` and `$addToSet` make.
 */
export function assertUpsertDepth(update: OperatorUpdateTree): void {
	for (const stored of storedValuesOf(update)) {
		// An upsert inserts no source for $rename to move.
		if (stored.kind === 'moved') continue;

		const levels = stored.kind === 'given' ? valueDepth(stored.value) : 0;

		assertRowLevels(stored.path, stored.op === '$push' || stored.op === '$addToSet' ? levels + 1 : levels);
	}

	// An empty $each stores no element, but its list still sits at the path.
	for (const clause of update.clauses) {
		for (const entry of clause.entries) {
			if ('form' in entry && entry.form === 'each' && entry.each.length === 0) assertRowLevels(entry.path, 0);
		}
	}
}
