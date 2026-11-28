import type { ValueTake } from '../sites.js';

import { RootContext } from '../context.js';
import { ClauseError } from '../errors.js';
import { takeValue } from '../filter/transforms.js';
import { bsonText, defineField, isPlainObject, ownEntries, Plain } from '../helpers.js';
import { matches, PathMatch } from '../matcher.js';
import { fieldOfSegments, FieldPath, Segment } from '../path.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/** A value of an inserted document, at its path. */
export type DocumentNode =
	| { entries: readonly { key: string, value: DocumentNode }[], kind: 'object', path: FieldPath, raw?: object }
	| { items: readonly DocumentNode[], kind: 'array', path: FieldPath, raw?: readonly unknown[] }
	| { kind: 'value', path: FieldPath, value: unknown };

/** A parsed inserted document: a literal with no operators, every value at its path. */
export interface DocumentTree<TSchema = unknown> {
	kind: 'item',
	root: Extract<DocumentNode, { kind: 'object' }>,
	/** @internal Carries the schema's type; never set. */
	readonly schema?: TSchema
}

/** A value a document stores. */
export interface DocumentValue {
	path: FieldPath,
	value: unknown
}

const rootPath: FieldPath = { field: '', raw: '', segments: [] };

function childPath(parent: FieldPath, segment: Segment): FieldPath {
	const segments = [...parent.segments, segment];

	return { field: fieldOfSegments(segments), raw: parent.raw ? `${parent.raw}.${segment.text}` : segment.text, segments };
}

/** Every value `document` stores, at every path, outermost first: each object and list as well as what it holds. */
export function documentValues(document: DocumentTree): DocumentValue[] {
	const found: DocumentValue[] = [];
	const visit = (node: DocumentNode): void => {
		found.push({ path: node.path, value: serializeNode(node) });

		if (node.kind === 'object') for (const { value } of node.entries) visit(value);
		if (node.kind === 'array') for (const item of node.items) visit(item);
	};

	for (const { value } of document.root.entries) visit(value);

	return found;
}

/** @internal `document` with each matched value replaced: whole where its path matches, otherwise what lies below it. */
export function mapDocumentTree<TSchema>(document: DocumentTree<TSchema>, match: PathMatch, take: ValueTake): DocumentTree<TSchema> {
	const root = mapNode(document.root, match, take) as DocumentTree['root'];

	return root === document.root ? document : { kind: 'item', root };
}

function mapNode(node: DocumentNode, match: PathMatch, take: ValueTake): DocumentNode {
	if (node.path.raw !== '' && matches(match, node.path)) {
		const given = serializeNode(node);
		const value = takeValue(take, { context: RootContext, op: 'insert', path: node.path, role: 'stored', value: given });

		return Object.is(value, given) ? node : readNode(value, node.path, []);
	}

	if (node.kind === 'object') {
		let entries: undefined | { key: string, value: DocumentNode }[];

		for (const [index, entry] of node.entries.entries()) {
			const value = mapNode(entry.value, match, take);

			if (value !== entry.value) (entries ??= node.entries.slice())[index] = { key: entry.key, value };
		}

		return entries ? { entries, kind: 'object', path: node.path } : node;
	}

	if (node.kind === 'array') {
		let items: DocumentNode[] | undefined;

		for (const [index, item] of node.items.entries()) {
			const value = mapNode(item, match, take);

			if (value !== item) (items ??= node.items.slice())[index] = value;
		}

		return items ? { items, kind: 'array', path: node.path } : node;
	}

	return node;
}

/**
 * `raw` read as a document to insert. Refuses anything but a plain object at its root, a `__proto__`, `constructor` or
 * `prototype` key, and a `$`-prefixed key outside a DBRef, at any depth. Every key is one segment, dots and all.
 */
export function parseDocumentTree(raw: unknown): DocumentTree {
	if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', '', `A document must be an object, got ${bsonText(raw)}`);

	return { kind: 'item', root: readNode(raw, rootPath, []) as DocumentTree['root'] };
}

function readNode(value: unknown, path: FieldPath, seen: object[]): DocumentNode {
	if (Array.isArray(value) || isPlainObject(value)) {
		if (seen.includes(value)) throw new ClauseError('NotPlainData', path.raw, `The value at '${path.raw}' holds itself`);
		seen.push(value);
	}

	try {
		if (Array.isArray(value)) {
			return { items: value.map((item, index) => readNode(item, childPath(path, { index, kind: 'index', text: String(index) }), seen)), kind: 'array', path, raw: value };
		}

		if (isPlainObject(value)) {
			const isRef = Object.keys(value)[0] === '$ref' && Object.keys(value)[1] === '$id';

			return {
				entries: ownEntries(value).map(([key, item]) => {
					const at = path.raw ? `${path.raw}.${key}` : key;

					if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', at, `A document may not name a field '${key}'`);
					if (key.startsWith('$') && !(isRef && ['$db', '$id', '$ref'].includes(key))) throw new ClauseError('OperatorSegment', at, `The dollar ($) prefixed field '${key}' in '${at}' is not valid for storage`);

					return { key, value: readNode(item, childPath(path, { kind: 'field', text: key }), seen) };
				}),
				kind: 'object',
				path,
				raw: value
			};
		}

		return { kind: 'value', path, value };
	} finally {
		if (Array.isArray(value) || isPlainObject(value)) seen.pop();
	}
}

export function serializeDocument(document: DocumentTree): Plain {
	return serializeNode(document.root) as Plain;
}

function serializeNode(node: DocumentNode): unknown {
	switch (node.kind) {
		case 'array': return node.raw ?? node.items.map(serializeNode);
		case 'object': {
			if (node.raw) return node.raw;

			const result: Plain = {};

			for (const { key, value } of node.entries) defineField(result, key, serializeNode(value));

			return result;
		}
		case 'value': return node.value;
	}
}
