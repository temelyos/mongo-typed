import type { StageField, StageNode, UpdateClause, UpdateEntry, UpdateTree } from './nodes.js';

import { serializeExpression } from '../expression/serialize.js';
import { serializeCondition, serializeElementMatch } from '../filter/serialize.js';
import { serializeProjection } from '../projection/serialize.js';
import { defineField, Plain } from '../shared/objects.js';

function serializeClause(clause: UpdateClause): Plain {
	if (clause.raw) return clause.raw as Plain;

	const result: Plain = {};

	for (const entry of clause.entries) defineField(result, entry.path.raw, serializeEntry(entry));

	return result;
}

function serializeEntry(entry: UpdateEntry): unknown {
	switch (entry.op) {
		case '$addToSet':
		case '$push': {
			if (entry.form === 'one') return entry.value;
			if (entry.raw) return entry.raw;

			const modifiers: Plain = {};

			for (const { key, value } of entry.modifiers) modifiers[key] = key === '$each' ? entry.each : value;

			return modifiers;
		}
		case '$pull': return entry.match.kind === 'condition' ? serializeCondition(entry.match.condition) : serializeElementMatch(entry.match);
		case '$pullAll': return entry.raw ?? entry.values;
		case '$rename': return entry.to.raw;
		default: return entry.value;
	}
}

function serializeFields(fields: readonly StageField[]): Plain {
	const result: Plain = {};

	for (const field of fields) defineField(result, field.key, field.kind === 'nested' ? field.raw ?? serializeFields(field.entries) : serializeExpression(field.value));

	return result;
}

function serializeStage(stage: StageNode): Plain {
	if (stage.raw) return stage.raw as Plain;

	switch (stage.op) {
		case '$addFields':
		case '$set':
			return { [stage.op]: serializeFields(stage.fields) };
		case '$project': return { $project: serializeProjection(stage.projection) };
		case '$replaceRoot': return { $replaceRoot: { newRoot: serializeExpression(stage.newRoot) } };
		case '$replaceWith': return { $replaceWith: serializeExpression(stage.value) };
		case '$unset': return { $unset: stage.spec };
	}
}

export function serializeUpdate(update: UpdateTree): object {
	if (update.form === 'pipeline') return update.raw ?? update.stages.map(serializeStage);
	if (update.raw) return update.raw;

	const result: Plain = {};

	for (const clause of update.clauses) result[clause.op] = serializeClause(clause);

	return result;
}
