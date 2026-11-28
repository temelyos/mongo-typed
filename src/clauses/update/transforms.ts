import type { ValueTake } from '../sites.js';
import type { ArrayFilterNode, StageField, StageNode, UpdateClause, UpdateEntry, UpdateTree } from './nodes.js';

import { RootContext } from '../context.js';
import { mapElementMatch, mapFilterTree, mapList, takeValue } from '../filter/transforms.js';
import { isPlainObject, ownEntries, Plain } from '../helpers.js';
import { matches, PathMatch } from '../matcher.js';
import { documentKeyPath, fieldOfSegments, FieldPath, joinFieldPaths } from '../path.js';

/** The path up to and including the first `$[identifier]` of `clauses`. */
function listBase(clauses: readonly UpdateClause[], identifier: string): FieldPath | undefined {
	for (const { entries } of clauses) {
		for (const { path } of entries) {
			const at = path.segments.findIndex(segment => segment.kind === 'filtered' && segment.identifier === identifier);

			if (at >= 0) {
				const segments = path.segments.slice(0, at + 1);

				return { field: fieldOfSegments(segments), raw: segments.map(segment => segment.text).join('.'), segments };
			}
		}
	}

	return undefined;
}

/** An array filter's paths read from the list its identifier names: `e.sku` under `lines.$[e]` is `lines.$[e].sku`. */
function mapArrayFilter(node: ArrayFilterNode, clauses: readonly UpdateClause[], match: PathMatch, take: ValueTake): ArrayFilterNode {
	const base = listBase(clauses, node.identifier);

	if (!base) return node;

	const toList = (path: FieldPath): FieldPath => {
		const rest = path.segments.slice(1);

		return rest.length === 0 ? base : joinFieldPaths(base, { field: fieldOfSegments(rest), raw: rest.map(segment => segment.text).join('.'), segments: rest });
	};
	const filter = mapFilterTree(node.filter, path => matches(match, toList(path)), site => take({ ...site, path: toList(site.path) }));

	return filter === node.filter ? node : { filter, identifier: node.identifier };
}

function mapClause(clause: UpdateClause, match: PathMatch, take: ValueTake): UpdateClause {
	const entries = mapList(clause.entries, entry => mapEntry(entry, match, take));

	return entries === clause.entries ? clause : { entries, op: clause.op };
}

function mapEntry(entry: UpdateEntry, match: PathMatch, take: ValueTake): UpdateEntry {
	switch (entry.op) {
		case '$addToSet':
		case '$push': {
			if (entry.form === 'one') {
				const value = mapStoredValue(entry.value, entry.path, entry.op, match, take);

				return Object.is(value, entry.value) ? entry : { ...entry, value };
			}

			const each = mapList(entry.each, item => mapStoredValue(item, entry.path, entry.op, match, take));

			return each === entry.each ? entry : { each, form: 'each', modifiers: entry.modifiers, op: entry.op, path: entry.path };
		}
		case '$max':
		case '$min':
		case '$set':
		case '$setOnInsert': {
			const value = mapStoredValue(entry.value, entry.path, entry.op, match, take);

			return Object.is(value, entry.value) ? entry : { op: entry.op, path: entry.path, value };
		}
		case '$pull': {
			const mapped = mapElementMatch(entry.match, entry.path, match, take, {}, RootContext);

			return mapped === entry.match ? entry : { match: mapped, op: '$pull', path: entry.path };
		}
		case '$pullAll': {
			if (!matches(match, entry.path)) return entry;

			const values = mapList(entry.values, value => takeValue(take, { context: RootContext, op: '$pullAll', path: entry.path, role: 'operand', value }));

			return values === entry.values ? entry : { op: '$pullAll', path: entry.path, values };
		}
		default: return entry;
	}
}

function mapFields(fields: readonly StageField[], op: string, match: PathMatch, take: ValueTake): readonly StageField[] {
	return mapList(fields, (field) => {
		if (field.kind === 'nested') {
			const entries = mapFields(field.entries, op, match, take);

			return entries === field.entries ? field : { entries, key: field.key, kind: 'nested', path: field.path };
		}

		if (field.value.kind !== 'value') return field;

		const value = mapStoredValue(field.value.value, field.path, op, match, take);

		return Object.is(value, field.value.value) ? field : { key: field.key, kind: 'value', path: field.path, value: { kind: 'value', value } };
	});
}

function mapStage(stage: StageNode, match: PathMatch, take: ValueTake): StageNode {
	if (stage.op !== '$addFields' && stage.op !== '$set') return stage;

	const fields = mapFields(stage.fields, stage.op, match, take);

	return fields === stage.fields ? stage : { fields, op: stage.op };
}

/**
 * `value`, stored at `path`, with each matched value replaced: the value whole where `path` matches, otherwise each
 * key of an object and element of a list below it, as a document's paths name them.
 */
export function mapStoredValue(value: unknown, path: FieldPath, op: string, match: PathMatch, take: ValueTake): unknown {
	if (matches(match, path)) return takeValue(take, { context: RootContext, op, path, role: 'stored', value });

	if (Array.isArray(value)) {
		const items = mapList(value, (item, index) => mapStoredValue(item, documentKeyPath(path, String(index), true), op, match, take));

		return items === value ? value : items;
	}

	if (isPlainObject(value)) {
		let result: Plain | undefined;

		for (const [key, item] of ownEntries(value)) {
			const mapped = mapStoredValue(item, documentKeyPath(path, key, false), op, match, take);

			if (!Object.is(mapped, item)) {
				result ??= { ...value };
				result[key] = mapped;
			}
		}

		return result ?? value;
	}

	return value;
}

/** @internal `update` with each matched value replaced by `take`'s result; the same tree when none changes. */
export function mapUpdateTree<TSchema>(update: UpdateTree<TSchema>, match: PathMatch, take: ValueTake): UpdateTree<TSchema> {
	if (update.form === 'pipeline') {
		const stages = mapList(update.stages, stage => mapStage(stage, match, take));

		return stages === update.stages ? update : { form: 'pipeline', kind: 'update', stages };
	}

	const clauses = mapList(update.clauses, clause => mapClause(clause, match, take));
	const arrayFilters = mapList(update.arrayFilters, node => mapArrayFilter(node, update.clauses, match, take));

	return clauses === update.clauses && arrayFilters === update.arrayFilters ? update : { arrayFilters, clauses, form: 'operators', kind: 'update' };
}
