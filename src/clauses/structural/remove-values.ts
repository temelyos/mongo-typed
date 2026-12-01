/**
 * Taking values out of what an update or a document stores: a key out of its object, an element out of its list. Where
 * `mapValues` replaces a value in its place, `removeValues` leaves no place behind.
 */
import type { DocumentNode, DocumentTree } from '../document/nodes.js';
import type { ValueSite } from '../sites.js';
import type { OperatorUpdateTree, UpdateClause, UpdateEntry, UpdateTree } from '../update/nodes.js';

import { RootContext } from '../context.js';
import { serializeDocumentNode } from '../document/serialize.js';
import { ClauseError } from '../errors.js';
import { matches, PathMatch } from '../matcher.js';
import { childPath, FieldPath } from '../path.js';
import { defineField, kindOf, ownEntries, Plain } from '../shared/objects.js';
import { assertPushedValue, assertRowValue, valueKind } from '../shared/values.js';
import { mapList } from '../shared/walk.js';
import { keyPath } from '../update/constants.js';

/** Which values `removeValues` asks about, and the test that takes them. */
export interface Removal {
	readonly match: PathMatch,
	readonly test: RemoveTest
}

/** Whether the value at a site goes: asked of each value at a matched path, once what it holds has been asked of. */
export type RemoveTest = (site: ValueSite) => boolean;

/** Whether `value`, at `path`, stored by `op`, goes. */
function isRemoved(value: unknown, path: FieldPath, op: string, { match, test }: Removal): boolean {
	if (!matches(match, path)) return false;

	const isTaken = test({ context: RootContext, op, path, role: 'stored', value });

	if (typeof isTaken !== 'boolean') throw new TypeError(`removeValues: expected test to return a boolean, got ${kindOf(isTaken)}`);

	return isTaken;
}

/** `document` without the values `removal` takes, its top-level fields among them. */
export function removeDocumentValues<TSchema>(document: DocumentTree<TSchema>, removal: Removal): DocumentTree<TSchema> {
	const root = removeNodes(document.root, removal, true) as DocumentTree['root'];

	if (root === document.root) return document;

	const id = root.entries.find(({ key }) => key === '_id');

	if (id && !document.root.entries.includes(id)) assertRowValue(id.value.path, serializeDocumentNode(id.value), '_id', false);

	return { kind: 'item', root };
}

/** `entry` without the values below it `removal` takes: inside what it stores, and the items `$each` adds. */
function removeEntryValues(entry: UpdateEntry, removal: Removal): UpdateEntry {
	switch (entry.op) {
		case '$addToSet':
		case '$push': {
			if (entry.form === 'one') {
				const value = removeHeld(entry.value, entry.path, entry.op, removal);

				if (Object.is(value, entry.value)) return entry;
				assertPushedValue(entry.path, value);

				return { ...entry, value };
			}

			const each = removeItems(entry.each, () => entry.path, entry.op, removal);

			if (each === entry.each) return entry;
			for (const item of each) assertPushedValue(entry.path, item);

			return { each, form: 'each', modifiers: entry.modifiers, op: entry.op, path: entry.path };
		}
		case '$max':
		case '$min':
		case '$set':
		case '$setOnInsert': {
			const value = removeHeld(entry.value, entry.path, entry.op, removal);

			if (Object.is(value, entry.value)) return entry;
			assertRowValue(entry.path, value);

			return { op: entry.op, path: entry.path, value };
		}
		default: return entry;
	}
}

/** What `value`, at `path`, holds, without what `removal` takes; `value` itself isn't asked. The same value when none goes. */
function removeHeld(value: unknown, path: FieldPath, op: string, removal: Removal): unknown {
	switch (valueKind(value)) {
		case 'array': return removeItems(value as readonly unknown[], index => childPath(path, { index, kind: 'index', text: String(index) }), op, removal);
		case 'object': {
			const entries = ownEntries(value as object);
			let result: Plain | undefined;

			for (const [index, [key, item]] of entries.entries()) {
				const at = keyPath(path, key);
				const kept = removeHeld(item, at, op, removal);
				const isGone = isRemoved(kept, at, op, removal);

				if (!result && (isGone || !Object.is(kept, item))) {
					// Written back as a plain object, as mapValues writes one it changes.
					result = {};
					for (const [before, held] of entries.slice(0, index)) defineField(result, before, held);
				}
				if (result && !isGone) defineField(result, key, kept);
			}

			return result ?? value;
		}
		default: return value;
	}
}

/** `items`, each at `pathOf(index)`, without those `removal` takes or what they hold that it takes. */
function removeItems(items: readonly unknown[], pathOf: (index: number) => FieldPath, op: string, removal: Removal): readonly unknown[] {
	let result: undefined | unknown[];

	for (const [index, item] of items.entries()) {
		const at = pathOf(index);
		const kept = removeHeld(item, at, op, removal);
		const isGone = isRemoved(kept, at, op, removal);

		if (!result && (isGone || !Object.is(kept, item))) result = items.slice(0, index);
		if (result && !isGone) result.push(kept);
	}

	return result ?? items;
}

/** `node` without what it holds that `removal` takes; `node` itself isn't asked. */
function removeNodes(node: DocumentNode, removal: Removal, isRoot = false): DocumentNode {
	if (node.kind === 'value') return node;

	const kept = (child: DocumentNode, isRowId = false) => {
		const next = removeNodes(child, removal);

		if (!isRemoved(serializeDocumentNode(next), child.path, 'insert', removal)) return next;
		// Without its _id, the row would take one the driver makes up.
		if (isRowId) throw new ClauseError('TransformRefused', '_id', 'removeValues takes the row\'s _id, which a document keeps');

		return undefined;
	};

	if (node.kind === 'object') {
		const entries = node.entries.flatMap((entry) => {
			const value = kept(entry.value, isRoot && entry.key === '_id');

			return value === undefined ? [] : [value === entry.value ? entry : { key: entry.key, value }];
		});

		return entries.length === node.entries.length && entries.every((entry, index) => entry === node.entries[index]) ? node : { entries, kind: 'object', path: node.path };
	}

	const items = node.items.flatMap((item) => {
		const value = kept(item);

		return value === undefined ? [] : [value];
	});

	return items.length === node.items.length && items.every((item, index) => item === node.items[index]) ? node : { items, kind: 'array', path: node.path };
}

/** `update`, of operators, without the values below its entries `removal` takes; the same tree when none goes. */
export function removeUpdateValues<TSchema>(update: UpdateTree<TSchema>, removal: Removal): UpdateTree<TSchema> {
	if (update.form === 'pipeline') throw new ClauseError('TransformRefused', '', 'removeValues takes an update of operators; a pipeline\'s values sit in its stages');

	const clauses = mapList(update.clauses, (clause): UpdateClause => {
		const entries = mapList(clause.entries, entry => removeEntryValues(entry, removal));

		return entries === clause.entries ? clause : { entries, op: clause.op };
	});

	return clauses === update.clauses ? update : { ...update, clauses } as OperatorUpdateTree<TSchema>;
}
