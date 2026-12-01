import type { ExpressionNode } from '../expression/nodes.js';
import type { ProjectionEntry } from '../projection/nodes.js';
import type { ValueTake } from '../sites.js';
import type { ArrayFilterEntry, StageField, StageNode, UpdateClause, UpdateEntry, UpdateTree } from './nodes.js';

import { RootContext } from '../context.js';
import { ClauseError } from '../errors.js';
import { constantNode, constantOf } from '../expression/constant.js';
import { mapElementMatch, mapFilterTree } from '../filter/transforms.js';
import { matches, PathMatch } from '../matcher.js';
import { childPath, fieldOfSegments, FieldPath, joinFieldPaths } from '../path.js';
import { defineField, ownEntries, Plain } from '../shared/objects.js';
import { parsedFrom } from '../shared/raw.js';
import { assertPushedValue, assertRowValue, valueKind } from '../shared/values.js';
import { mapList, takeValue } from '../shared/walk.js';
import { keyPath, RowPath } from './constants.js';
import { readsAsModifiers } from './operators.js';
import { assertStoredConstants } from './pipeline.js';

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
function mapArrayFilter(node: ArrayFilterEntry, clauses: readonly UpdateClause[], match: PathMatch, take: ValueTake): ArrayFilterEntry {
	if ('kind' in node) return node;

	const base = listBase(clauses, node.identifier);

	if (!base) return node;

	const toList = (path: FieldPath): FieldPath => {
		const rest = path.segments.slice(1);

		return rest.length === 0 ? base : joinFieldPaths(base, { field: fieldOfSegments(rest), raw: rest.map(segment => segment.text).join('.'), segments: rest });
	};
	const filter = mapFilterTree(node.filter, path => matches(match, toList(path)), site => take({ ...site, path: toList(site.path) }));

	return filter === node.filter ? node : { filter, identifier: node.identifier };
}

function mapClause(clause: UpdateClause, match: PathMatch, take: ValueTake, ignoreUndefined: boolean): UpdateClause {
	const entries = mapList(clause.entries, entry => mapEntry(entry, match, take, ignoreUndefined));

	return entries === clause.entries ? clause : { entries, op: clause.op };
}

/**
 * The constants `node` stores at `path` mapped, each put back as a constant, wrapped in `$literal` where a constant would
 * read as an expression: itself when constant, a document's entries, `$mergeObjects`' documents.
 */
function mapConstants(node: ExpressionNode, path: FieldPath, op: string, match: PathMatch, take: ValueTake): ExpressionNode {
	const constant = constantOf(node);

	if (constant && path.raw !== '') {
		const value = mapStoredValue(constant.value, path, op, match, take);

		return Object.is(value, constant.value) ? node : constantNode(value);
	}

	if (node.kind === 'document') {
		const entries = mapList(node.entries, (entry) => {
			const value = mapConstants(entry.value, keyPath(path, entry.key), op, match, take);

			return value === entry.value ? entry : { key: entry.key, value };
		});

		return entries === node.entries ? node : { entries, kind: 'document' };
	}

	if (node.kind === 'operator' && node.op === '$mergeObjects') {
		const args = mapList(node.args, arg => mapConstants(arg, path, op, match, take));

		return args === node.args ? node : { args, form: node.form, kind: 'operator', op: '$mergeObjects' };
	}

	return node;
}

function mapEntry(entry: UpdateEntry, match: PathMatch, take: ValueTake, ignoreUndefined: boolean): UpdateEntry {
	// On a tree read with `ignoreUndefined`, an entry's own value mapped to `undefined` would be no entry.
	const stored = (value: unknown, given: unknown): unknown => {
		if (ignoreUndefined && value === undefined && given !== undefined) throw new ClauseError('TransformRefused', entry.path.raw, `The ${entry.op} entry at '${entry.path.raw}' is mapped to undefined, which this tree reads as no entry: removeEntries removes one`);

		return value;
	};

	switch (entry.op) {
		case '$addToSet':
		case '$push': {
			if (entry.form === 'one') {
				const value = stored(mapStoredValue(entry.value, entry.path, entry.op, match, take, ignoreUndefined), entry.value);

				if (Object.is(value, entry.value)) return entry;

				assertPushedValue(entry.path, value);

				// A value that would read as modifiers goes back as the one element of `$each`.
				return readsAsModifiers(entry.op, value)
					? { each: [value], form: 'each', modifiers: [{ key: '$each', value: [value] }], op: entry.op, path: entry.path }
					: { ...entry, value };
			}

			// An element is kept, an undefined one too, as a list keeps it.
			const each = mapList(entry.each, item => mapStoredValue(item, entry.path, entry.op, match, take, ignoreUndefined));

			if (each === entry.each) return entry;
			for (const item of each) assertPushedValue(entry.path, item);

			return { each, form: 'each', modifiers: entry.modifiers, op: entry.op, path: entry.path };
		}
		case '$max':
		case '$min':
		case '$set':
		case '$setOnInsert': {
			const value = stored(mapStoredValue(entry.value, entry.path, entry.op, match, take, ignoreUndefined), entry.value);

			if (Object.is(value, entry.value)) return entry;
			assertRowValue(entry.path, value);

			return { op: entry.op, path: entry.path, value };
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

		const value = mapConstants(field.value, field.path, op, match, take);

		return value === field.value ? field : { key: field.key, kind: 'value', path: field.path, value };
	});
}

function mapProjectionEntries(entries: readonly ProjectionEntry[], match: PathMatch, take: ValueTake): readonly ProjectionEntry[] {
	return mapList(entries, (entry) => {
		if (entry.kind === 'nested') {
			const inner = mapProjectionEntries(entry.entries, match, take);

			return inner === entry.entries ? entry : { entries: inner, key: entry.key, kind: 'nested', path: entry.path };
		}
		if (entry.kind !== 'expression') return entry;

		const expression = mapConstants(entry.expression, entry.path, '$project', match, take);

		return expression === entry.expression ? entry : { ...entry, expression };
	});
}

function mapStage(stage: StageNode, match: PathMatch, take: ValueTake): StageNode {
	switch (stage.op) {
		case '$addFields':
		case '$set': {
			const fields = mapFields(stage.fields, stage.op, match, take);

			return fields === stage.fields ? stage : { fields, op: stage.op };
		}
		case '$project': {
			const entries = mapProjectionEntries(stage.projection.entries, match, take);

			return entries === stage.projection.entries ? stage : { op: '$project', projection: parsedFrom({ ...stage.projection, entries }, undefined) };
		}
		case '$replaceRoot': {
			const newRoot = mapConstants(stage.newRoot, RowPath, stage.op, match, take);

			return newRoot === stage.newRoot ? stage : { newRoot, op: '$replaceRoot' };
		}
		case '$replaceWith': {
			const value = mapConstants(stage.value, RowPath, stage.op, match, take);

			return value === stage.value ? stage : { op: '$replaceWith', value };
		}
		case '$unset': return stage;
	}
}

/**
 * `value`, stored at `path`, with each matched value replaced: the value whole where `path` matches, otherwise each
 * key of an object and element of a list below it. A DBRef, a date and a BSON value are values of their own. What it
 * gives back is its caller's to check where it lands, whole: a DBRef's keys in an `_id` go by their places there. With
 * `ignoreUndefined`, a key of an object mapped to `undefined` is left out; a list keeps its elements.
 */
export function mapStoredValue(value: unknown, path: FieldPath, op: string, match: PathMatch, take: ValueTake, ignoreUndefined = false): unknown {
	if (matches(match, path)) return takeValue(take, { context: RootContext, op, path, role: 'stored', value });

	switch (valueKind(value)) {
		case 'array': {
			const items = mapList(value as unknown[], (item, index) => mapStoredValue(item, childPath(path, { index, kind: 'index', text: String(index) }), op, match, take, ignoreUndefined));

			return items === value ? value : items;
		}
		case 'leaf': return value;
		case 'object': {
			let result: Plain | undefined;

			for (const [key, item] of ownEntries(value as object)) {
				const mapped = mapStoredValue(item, keyPath(path, key), op, match, take, ignoreUndefined);

				if (!Object.is(mapped, item)) {
					result ??= { ...(value as Plain) };
					if (ignoreUndefined && mapped === undefined) delete result[key];
					else defineField(result, key, mapped);
				}
			}

			return result ?? value;
		}
	}
}

/**
 * `update` with each matched value replaced by `take`'s result; the same tree when none changes. With `ignoreUndefined`
 * (the tree was read so), a stored value mapped is read so too.
 */
export function mapUpdateTree<TSchema>(update: UpdateTree<TSchema>, match: PathMatch, take: ValueTake, ignoreUndefined = false): UpdateTree<TSchema> {
	if (update.form === 'pipeline') {
		const stages = mapList(update.stages, (stage) => {
			const mapped = mapStage(stage, match, take);

			if (mapped !== stage) assertStoredConstants(mapped);

			return mapped;
		});

		return stages === update.stages ? update : { form: 'pipeline', kind: 'update', stages };
	}

	const clauses = mapList(update.clauses, clause => mapClause(clause, match, take, ignoreUndefined));
	const arrayFilters = mapList(update.arrayFilters, node => mapArrayFilter(node, update.clauses, match, take));

	return clauses === update.clauses && arrayFilters === update.arrayFilters ? update : { arrayFilters, clauses, form: 'operators', kind: 'update' };
}
