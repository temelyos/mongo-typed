import type { ProjectionEntry, ProjectionTree } from './nodes.js';

import { serializeExpression } from '../expression/serialize.js';
import { serializeElementMatch } from '../filter/serialize.js';
import { unknownNode } from '../shared/brand.js';
import { defineField, Plain } from '../shared/objects.js';
import { sourceOf } from '../shared/raw.js';

function serializeEntries(entries: readonly ProjectionEntry[]): Plain {
	const result: Plain = {};

	for (const entry of entries) defineField(result, entry.key, serializeEntry(entry));

	return result;
}

function serializeEntry(entry: ProjectionEntry): unknown {
	switch (entry.kind) {
		case 'elemMatch': return sourceOf(entry) ?? { $elemMatch: serializeElementMatch(entry.match) };
		case 'expression': return serializeExpression(entry.expression);
		case 'flag': return entry.value;
		case 'meta': return sourceOf(entry) ?? { $meta: entry.keyword };
		case 'nested': return sourceOf(entry) ?? serializeEntries(entry.entries);
		case 'slice': return sourceOf(entry) ?? { $slice: entry.value };
		default: return unknownNode(entry);
	}
}

export function serializeProjection(projection: ProjectionTree): Plain {
	return (sourceOf(projection) as Plain | undefined) ?? serializeEntries(projection.entries);
}
