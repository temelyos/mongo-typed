import type { ProjectionEntry, ProjectionTree } from './nodes.js';

import { serializeExpression } from '../expression/serialize.js';
import { serializeElementMatch } from '../filter/serialize.js';
import { defineField, Plain } from '../shared/objects.js';

function serializeEntries(entries: readonly ProjectionEntry[]): Plain {
	const result: Plain = {};

	for (const entry of entries) defineField(result, entry.key, serializeEntry(entry));

	return result;
}

function serializeEntry(entry: ProjectionEntry): unknown {
	switch (entry.kind) {
		case 'elemMatch': return entry.raw ?? { $elemMatch: serializeElementMatch(entry.match) };
		case 'expression': return serializeExpression(entry.expression);
		case 'flag': return entry.value;
		case 'meta': return entry.raw ?? { $meta: entry.keyword };
		case 'nested': return entry.raw ?? serializeEntries(entry.entries);
		case 'slice': return entry.raw ?? { $slice: entry.value };
	}
}

export function serializeProjection(projection: ProjectionTree): Plain {
	return (projection.raw as Plain | undefined) ?? serializeEntries(projection.entries);
}
