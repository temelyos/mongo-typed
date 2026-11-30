/** `mapPaths` for an update of operators: its paths, `$rename` targets, `$pull` conditions, `$push` `$sort`s and array filters. */
import type { ArrayFilterEntry, OperatorUpdateTree, UpdateClause, UpdateEntry } from '../../update/nodes.js';
import type { Translate } from '../expressions.js';
import type { Mapping, Space } from './shared.js';

import { ClauseError } from '../../errors.js';
import { FieldPath, joinFieldPaths, parsePath, SegmentResolver } from '../../path.js';
import { defineField, isPlainObject, ownEntries, Plain } from '../../shared/objects.js';
import { isPositionalSegment } from '../../shared/segments.js';
import { mapList } from '../../shared/walk.js';
import { assertArrayFilterUse, assertNoConflicts, assertPushSort, assertRenameTarget, assertUpdatePathLength } from '../../update/operators.js';
import { assertUpsertDepth } from '../../update/upsert.js';
import { comparedValues, mapElementMatch, mapFilter } from './filter.js';
import { elementSpace, keepingValueKeys, refused, relativeKeys, rootTranslate, splitValueKeys, texts, touch, withSegments } from './shared.js';

/** The operators storing the value they are given. */
const storing: ReadonlySet<string> = new Set(['$addToSet', '$max', '$min', '$push', '$set', '$setOnInsert']);

/** Each `$[identifier]` of `clauses`: the lists it filters, as written up to it, and how a schema reads its fields. */
function listsOf(clauses: readonly UpdateClause[], resolve: SegmentResolver | undefined): { lists: Map<string, string[]>, read: Map<string, SegmentResolver | undefined> } {
	const lists = new Map<string, string[]>();
	const read = new Map<string, SegmentResolver | undefined>();

	for (const { entries } of clauses) {
		for (const { path } of entries) {
			const below: string[] = [];

			for (const [index, segment] of path.segments.entries()) {
				if (segment.kind === 'filtered') {
					const list = path.segments.slice(0, index + 1).map(each => each.text).join('.');
					const known = lists.get(segment.identifier) ?? [];
					const prefix = [...below];

					if (!known.includes(list)) known.push(list);
					lists.set(segment.identifier, known);
					// An identifier's fields are read below the list it first filters, as the parse reads them.
					if (!read.has(segment.identifier)) read.set(segment.identifier, resolve && ((at, text) => (at.length === 0 ? { isDeclared: true, kind: 'field' } : resolve([...prefix, ...at.slice(1)], text))));
				}
				if (!isPositionalSegment(segment)) below.push(segment.text);
			}
		}
	}

	return { lists, read };
}

/**
 * An array filter's fields renamed as the lists they filter (`lines.$[l].qty` for `l.qty`), once per list the update
 * names it by; the new path's part after `$[l]` is the field, the same for every list, or refused.
 */
function mapArrayFilter(entry: ArrayFilterEntry, lists: ReadonlyMap<string, readonly string[]>, read: ReadonlyMap<string, SegmentResolver | undefined>, mapping: Mapping): ArrayFilterEntry {
	if ('kind' in entry) return entry;

	const { identifier } = entry;
	const resolve = read.get(identifier);
	const listTranslate = rootTranslate(mapping, 'update');
	const translate: Translate = keepingValueKeys((path) => {
		const rest = path.raw.slice(identifier.length + 1);
		let found: string | undefined;

		for (const list of lists.get(identifier) ?? []) {
			const whole = parsePath(rest ? `${list}.${rest}` : list, 'update', { resolve: mapping.options.resolve });
			const moved = listTranslate(whole) ?? whole;
			const at = moved.segments.findIndex(segment => segment.kind === 'filtered' && segment.identifier === identifier);

			if (at < 0) throw refused(moved.raw, `'${moved.raw}' no longer names $[${identifier}], whose array filter reads '${path.raw}'`);

			const field = [identifier, ...moved.segments.slice(at + 1).map(segment => segment.text)].join('.');

			if (found !== undefined && found !== field) throw refused(path.raw, `The lists $[${identifier}] filters move '${path.raw}' apart: '${found}' and '${field}'`);
			found = field;
		}

		if (found === undefined || found === path.raw) return undefined;

		return parsePath(found, 'arrayFilter', { resolve });
	});
	// An array filter's field names a path of each list the update filters by its identifier, value keys after it.
	const rowsOf = (path: FieldPath) => {
		const [head, keys] = splitValueKeys(path);

		return (lists.get(identifier) ?? []).map((list) => {
			const rest = head.raw.slice(identifier.length + 1);

			return withSegments(parsePath(rest ? `${list}.${rest}` : list, 'update', { resolve: mapping.options.resolve }), keys);
		});
	};
	const space: Space = { read: (raw, base) => parsePath(raw, 'arrayFilter', { prefix: texts(base), resolve }), resolve, rowsOf, translate };
	const filter = mapFilter(entry.filter, space, undefined, undefined, mapping);

	return filter === entry.filter ? entry : { ...entry, filter };
}

/** `$push`'s `$sort` by the fields of its elements, those fields moved; two landing on one path refused. */
function mapPushSort(entry: Extract<UpdateEntry, { form: 'each' }>, path: FieldPath, mapping: Mapping): Extract<UpdateEntry, { form: 'each' }> {
	const modifiers = mapList(entry.modifiers, (modifier) => {
		if (modifier.key !== '$sort' || !isPlainObject(modifier.value)) return modifier;

		const space = elementSpace(mapping, entry.path, path, texts(path));
		let isChanged = false;
		const sort: Plain = {};

		for (const [key, direction] of ownEntries(modifier.value)) {
			const field = parsePath(key, 'filter');
			const moved = space.translate(field);
			const next = moved?.raw ?? key;

			touch(mapping, 'read', joinFieldPaths(entry.path, field));
			if (moved) isChanged = true;
			if (Object.hasOwn(sort, next)) throw new ClauseError('PathConflict', next, `The $sort would name '${next}' twice`);
			defineField(sort, next, direction);
		}

		if (!isChanged) return modifier;
		assertPushSort(sort, detail => new ClauseError('InvalidOperand', path.raw, detail));

		return { key: '$sort', value: sort };
	});

	return modifiers === entry.modifiers && path === entry.path ? entry : { ...entry, modifiers, path };
}

export function mapUpdatePaths(update: OperatorUpdateTree, mapping: Mapping): OperatorUpdateTree {
	const entryTranslate = rootTranslate(mapping, 'update');
	const clauses = mapList(update.clauses, (clause): UpdateClause => {
		const entries = mapList(clause.entries, (entry): UpdateEntry => {
			const path = entryTranslate(entry.path) ?? entry.path;

			touch(mapping, 'written', entry.path);

			if (path !== entry.path) assertUpdatePathLength(path, path.raw);

			switch (entry.op) {
				case '$pull': {
					// A condition on the elements themselves compares them whole, as an `$in` of objects does.
					if (entry.match.kind === 'condition') for (const value of comparedValues(entry.match.condition)) relativeKeys(mapping, entry.path, value);

					// Its fields are read below the list where it lands, as the parse reads them below the list it names.
					const match = mapElementMatch(entry.match, elementSpace(mapping, entry.path, path, texts(path)), undefined, undefined, mapping);

					return match === entry.match && path === entry.path ? entry : { match, op: '$pull', path };
				}
				case '$rename': {
					const to = entryTranslate(entry.to) ?? entry.to;

					touch(mapping, 'written', entry.to);

					if (path === entry.path && to === entry.to) return entry;
					assertRenameTarget(path, to);

					return { op: '$rename', path, to };
				}
				default:
					// A value it stores, an object, is written whole: its keys are read relative to the path.
					for (const value of 'each' in entry ? entry.each : 'values' in entry ? entry.values : 'value' in entry && storing.has(entry.op) ? [entry.value] : []) relativeKeys(mapping, entry.path, value);
					if ('form' in entry && entry.form === 'each') return mapPushSort(entry, path, mapping);
					return path === entry.path ? entry : { ...entry, path };
			}
		});

		if (entries === clause.entries) return clause;

		// An operator's entries are one object's keys: two on one path can't be written.
		const keys = new Set<string>();

		for (const { path } of entries) {
			if (keys.has(path.raw)) throw new ClauseError('PathConflict', path.raw, `The update would name '${path.raw}' twice in ${clause.op}`);
			keys.add(path.raw);
		}

		return { entries, op: clause.op };
	});
	const { lists } = listsOf(update.clauses, undefined);
	const { read } = listsOf(clauses, mapping.resolve);
	const arrayFilters = mapList(update.arrayFilters, entry => mapArrayFilter(entry, lists, read, mapping));

	if (clauses === update.clauses && arrayFilters === update.arrayFilters) return update;

	const next: OperatorUpdateTree = { ...update, arrayFilters, clauses };

	assertNoConflicts(clauses);
	assertArrayFilterUse(next);
	if (mapping.options.upsert) assertUpsertDepth(next);

	return next;
}
