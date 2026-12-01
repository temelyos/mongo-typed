import type { ArrayFilterEntry, ArrayFilterNode, OperatorUpdateTree, UpdateClause, UpdateEntry } from './nodes.js';

import { ClauseError } from '../errors.js';
import { variablesInScope } from '../expression/parse.js';
import { elementScope, isPathKeyword, parseElementMatch, parseFilterTree } from '../filter/parse.js';
import { isUpdateOperator, PUSH_MODIFIERS } from '../operators/update.js';
import { FieldPath, IdentifierPattern, parsePath, SegmentResolver } from '../path.js';
import { bsonText, bsonType, defineField, isPlainObject, joinPath, ownEntries, pathsOverlap, Plain } from '../shared/objects.js';
import { PathTrie } from '../shared/path-trie.js';
import { parsedFrom, sourceOf } from '../shared/raw.js';
import { isPositionalSegment } from '../shared/segments.js';
import { assertPushedValue, assertRowValue, bsonClass, DbRefKeys, integerValue, isDbRef, numericValue } from '../shared/values.js';
import { emptyLike } from '../shared/walk.js';
import { FlattenTest, shapedEntries } from './shaping.js';

export interface OperatorParseOptions {
	arrayFilters?: readonly unknown[],
	/** The objects `$set` and `$setOnInsert` write that are read as the fields they hold (see `shaping.ts`). */
	flatten?: FlattenTest,
	resolve?: SegmentResolver,
	/** The update upserts: the row it may insert is held to a document's depth (`MAX_DEPTH.document`). */
	upsert?: boolean,
	variables?: readonly string[]
}

const logical = new Set(['$and', '$nor', '$or']);

/** The most segments mongod 8.0.17 takes in an update's path (its probes: 255 taken, 256 refused). */
const MAX_UPDATE_PATH = 255;

/** Refuses `path` where it is longer than mongod takes in an update. */
export function assertUpdatePathLength(path: FieldPath, at: string): void {
	if (path.segments.length > MAX_UPDATE_PATH) throw new ClauseError('InvalidClause', at, "Field paths cannot contain more than 255 '.'");
}
const bitOperations = new Set(['and', 'or', 'xor']);

/** The identifiers `filter`, an array filter, names: the first segment of each of its paths, through `$and`, `$or` and `$nor`. */
export function arrayFilterIdentifiers(filter: unknown): string[] {
	if (!isPlainObject(filter)) return [];

	const identifiers = ownEntries(filter).flatMap(([key, value]): string[] => {
		if (logical.has(key) && Array.isArray(value)) return value.flatMap(arrayFilterIdentifiers);
		if (key.startsWith('$')) return [];

		return [key.split('.')[0]!];
	});

	return [...new Set(identifiers)];
}

/** Refuses `update` where a path names an identifier no array filter defines, or a filter's identifier no path names. */
export function assertArrayFilterUse(update: OperatorUpdateTree): void {
	const used = new Set<string>();
	const defined = new Set(update.arrayFilters.flatMap(each => ('kind' in each ? [] : [each.identifier])));

	for (const { entries } of update.clauses) {
		for (const entry of entries) {
			for (const path of entry.op === '$rename' ? [entry.path, entry.to] : [entry.path]) {
				for (const segment of path.segments) {
					if (segment.kind !== 'filtered') continue;
					used.add(segment.identifier);
					if (!defined.has(segment.identifier)) throw new ClauseError('MissingArrayFilter', path.raw, `No array filter found for identifier '${segment.identifier}' in path '${path.raw}'`);
				}
			}
		}
	}

	const unused = [...defined].find(identifier => !used.has(identifier));

	if (unused !== undefined) throw new ClauseError('UnusedArrayFilter', '', `The array filter for identifier '${unused}' was not used in the update`);
}

/** Refuses two paths one update writes that conflict, as mongod words it: the later path, and where. */
export function assertNoConflicts(clauses: readonly UpdateClause[]): void {
	const written = new PathTrie();

	for (const { entries } of clauses) {
		for (const entry of entries) {
			for (const path of entry.op === '$rename' ? [entry.path.raw, entry.to.raw] : [entry.path.raw]) {
				const conflict = written.conflict(path);

				if (conflict) throw new ClauseError('PathConflict', path, `Updating the path '${path}' would create a conflict at '${conflict.at}'`);
				written.add(path);
			}
		}
	}
}

/** `$push`'s `$sort`: 1 or -1 to sort elements whole, or a nonempty object of 1s and -1s by field. */
export function assertPushSort(sort: unknown, invalid: (detail: string) => ClauseError): void {
	if (isPlainObject(sort)) {
		const directions = Object.values(sort);

		if (directions.length === 0) throw invalid('The sort pattern is empty when it should be a set of fields.');

		for (const key of Object.keys(sort)) {
			if (key === '') throw invalid('The sort field cannot be empty');
			if (key.split('.').includes('')) throw invalid(`The sort field is a dotted field but has an empty part: ${key}`);
		}
		if (!directions.every(isSortDirection)) throw invalid('The sort element value must be either 1 or -1');
		return;
	}

	if (numericValue(sort) === undefined) throw invalid('The $sort is invalid: use 1/-1 to sort the whole element, or {field:1/-1} to sort embedded fields');
	if (!isSortDirection(sort)) throw invalid('The $sort element value must be either 1 or -1');
}

/** Refuses a `$rename` from `path` to `to` as mongod does: a positional end, a target too long, the same path, or one along the other. */
export function assertRenameTarget(path: FieldPath, to: FieldPath): void {
	const key = path.raw;
	const value = to.raw;

	if (path.segments.some(isPositionalSegment)) throw new ClauseError('RenameTarget', key, `The source field for $rename may not be dynamic: ${key}`);
	if (to.segments.some(isPositionalSegment)) throw new ClauseError('RenameTarget', key, `The destination field for $rename may not be dynamic: ${value}`);
	assertUpdatePathLength(to, key);
	if (value === key) throw new ClauseError('RenameTarget', key, `The source and target field for $rename must differ: ${key}: ${bsonText(value)}`);
	if (pathsOverlap(key, value)) throw new ClauseError('RenameTarget', key, `The source and target field for $rename must not be on the same path: ${key}: ${bsonText(value)}`);
}

/** The integer mongod's `$bit` takes: a 32- or 64-bit integer, never a double. */
function isBitOperand(value: unknown): boolean {
	return (typeof value === 'number' && Number.isInteger(value)) || typeof value === 'bigint' || bsonClass(value) === 'Int32' || bsonClass(value) === 'Long';
}

function isSortDirection(value: unknown): boolean {
	const number = numericValue(value);

	return number === 1 || number === -1;
}

/** The array path each `$[identifier]` of `clauses` first sits below, its segments as a schema reads them. */
function listsByIdentifier(clauses: readonly UpdateClause[]): Map<string, readonly string[]> {
	const lists = new Map<string, readonly string[]>();

	for (const { entries } of clauses) {
		for (const { path } of entries) {
			const read: string[] = [];

			for (const segment of path.segments) {
				if (segment.kind === 'filtered' && !lists.has(segment.identifier)) lists.set(segment.identifier, [...read]);
				if (!isPositionalSegment(segment)) read.push(segment.text);
			}
		}
	}

	return lists;
}

/** The array filters `options` hold, read again by the schema below the lists the statement names, where it gives one. */
function parseArrayFilters(clauses: readonly UpdateClause[], update: object, options: OperatorParseOptions, read: ArrayFilterEntry[]): ArrayFilterEntry[] {
	const lists = listsByIdentifier(clauses);
	const entries = options.resolve
		? readArrayFilters(options.arrayFilters ?? [], (identifier) => {
			const list = lists.get(identifier);

			return (prefix, text) => (prefix.length === 0 ? { isDeclared: true, kind: 'field' } : options.resolve!(list ? [...list, ...prefix.slice(1)] : prefix, text));
		})
		: read;
	const nodes = entries.filter((entry): entry is ArrayFilterNode => !('kind' in entry));
	const identifiers = new Set(nodes.map(({ identifier }) => identifier));

	for (const { entries } of clauses) {
		for (const entry of entries) {
			for (const path of entry.op === '$rename' ? [entry.path, entry.to] : [entry.path]) {
				for (const segment of path.segments) {
					if (segment.kind === 'filtered' && !identifiers.has(segment.identifier)) {
						throw new ClauseError('MissingArrayFilter', path.raw, `No array filter found for identifier '${segment.identifier}' in path '${path.raw}'`);
					}
				}
			}
		}
	}

	const unused = nodes.find(node => !lists.has(node.identifier));

	if (unused) throw new ClauseError('UnusedArrayFilter', '', `The array filter for identifier '${unused.identifier}' was not used in the update ${bsonText(update)}`);

	return entries;
}

function parseClause(op: string, clause: unknown, options: OperatorParseOptions): UpdateClause {
	if (!isUpdateOperator(op)) throw new ClauseError('UnknownOperator', op, `Unknown modifier: ${op}. Expected a valid update modifier or pipeline-style update specified as an array`);

	if (!isPlainObject(clause)) {
		throw new ClauseError('InvalidClause', op, `Modifiers operate on fields but we found type ${bsonType(clause)} instead. For example: {$mod: {<field>: ...}} not {${op}: ${bsonText(clause)}}`);
	}

	// Read as given, nothing to shape: each entry as it is.
	if (!options.flatten) return parsedFrom({ entries: ownEntries(clause).map(([key, value]) => parseEntry(op, key, value, options)), op }, clause);

	const given = ownEntries(clause);
	const entries: UpdateEntry[] = [];
	// The clause as read, where its entries were read as others: what it writes back as.
	let read: Plain | undefined;

	for (const [index, [key, value]] of given.entries()) {
		const shaped = shapedEntries(op, key, value, options);

		if (!read && (shaped.length !== 1 || shaped[0]![0] !== key || !Object.is(shaped[0]![1], value))) {
			read = emptyLike(clause);
			for (const [before, held] of given.slice(0, index)) defineField(read, before, held);
		}

		for (const [path, item, readPath] of shaped) {
			if (read) defineField(read, path, item);
			entries.push(parseEntry(op, path, item, options, readPath));
		}
	}

	return parsedFrom({ entries, op }, read ?? clause);
}

function parseEntry(op: UpdateClause['op'], key: string, value: unknown, options: OperatorParseOptions, read?: FieldPath): UpdateEntry {
	const path = read ?? parsePath(key, 'update', { resolve: options.resolve });
	const at = key;
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);

	assertUpdatePathLength(path, at);

	switch (op) {
		case '$addToSet':
		case '$push': {
			if (!readsAsModifiers(op, value)) {
				assertPushedValue(path, value, at);

				return { form: 'one', op, path, value };
			}

			const modifiers = ownEntries(value).map(([name, modifier]) => {
				if (op === '$addToSet' && name !== '$each') throw invalid(`Found unexpected fields after $each in $addToSet: ${bsonText(value)}`);
				if (!(PUSH_MODIFIERS as readonly string[]).includes(name)) throw invalid(`Unrecognized clause in ${op}: ${name}`);

				return { key: name, value: modifier };
			});
			const each = value['$each'];

			if (!Array.isArray(each)) throw invalid(`The argument to $each in ${op} must be an array but it was of type: ${bsonType(each)}`);

			for (const { key: name, value: modifier } of modifiers) {
				if ((name === '$position' || name === '$slice') && integerValue(modifier) === undefined) throw invalid(`The value for ${name} must be an integer value but was given type: ${bsonType(modifier)}`);
				if (name === '$sort') assertPushSort(modifier, invalid);
			}
			for (const [index, item] of each.entries()) assertPushedValue(path, item, joinPath(at, `$each.${index}`));

			return parsedFrom({ each, form: 'each', modifiers, op, path }, value);
		}
		case '$bit': {
			if (!isPlainObject(value)) throw invalid(`The $bit modifier is not compatible with a ${bsonType(value)}. You must pass in an embedded document: {$bit: {field: {and/or/xor: #}}`);

			const operations = ownEntries(value);

			if (operations.length === 0) throw invalid('You must pass in at least one bitwise operation. The format is: {$bit: {field: {and/or/xor: #}}');

			for (const [operation, operand] of operations) {
				if (!bitOperations.has(operation)) throw invalid(`The $bit modifier only supports 'and', 'or', and 'xor', not '${operation}' which is an unknown operator: {${operation}: ${bsonText(operand)}}`);
				if (!isBitOperand(operand)) throw invalid(`The $bit modifier field must be an Integer(32/64 bit); a '${bsonClass(operand) === 'Double' || typeof operand === 'number' ? 'double' : bsonType(operand)}' is not supported here: {${operation}: ${bsonText(operand)}}`);
			}

			return { op, path, value };
		}
		case '$currentDate':
			if (typeof value !== 'boolean') {
				if (!isPlainObject(value)) throw invalid(`${bsonType(value)} is not valid type for $currentDate. Please use a boolean ('true') or a $type expression ({$type: 'timestamp/date'}).`);

				const extra = Object.keys(value).find(name => name !== '$type');

				if (extra !== undefined) throw invalid(`Unrecognized $currentDate option: ${extra}`);
				if (value['$type'] !== 'date' && value['$type'] !== 'timestamp') throw invalid('The \'$type\' string field is required to be \'date\' or \'timestamp\': {$currentDate: {field : {$type: \'date\'}}}');
			}

			return { op, path, value };
		case '$inc':
		case '$mul':
			if (numericValue(value) === undefined) throw invalid(`Cannot ${op === '$inc' ? 'increment' : 'multiply'} with non-numeric argument: {${key}: ${bsonText(value)}}`);

			return { op, path, value };
		case '$max':
		case '$min':
		case '$set':
		case '$setOnInsert':
			assertRowValue(path, value, at);

			return { op, path, value };
		case '$pop': {
			if (numericValue(value) === undefined) throw invalid(`Expected a number in: ${key}: ${bsonText(value)}`);

			const direction = integerValue(value);

			if (direction === undefined) throw invalid(`Expected an integer: ${key}: ${bsonText(value)}`);
			if (direction !== 1 && direction !== -1) throw invalid(`$pop expects 1 or -1, found: ${bsonText(value)}`);

			return { op, path, value };
		}
		case '$pull': {
			const scope = { at, grammar: 'filter' as const, prefix: [], pull: 'top' as const, resolve: options.resolve, variables: variablesInScope(options.variables) };

			if (isPlainObject(value)) {
				const keys = Object.keys(value);

				// mongod reads the object as a condition on the element only led by one (`$gt`, not `$not`), and never
				// one holding a DBRef's keys: otherwise a filter on the element's fields, which it pulls each element by.
				if (keys[0]?.startsWith('$') && !isPathKeyword(keys[0]) && !keys.some(key => DbRefKeys.has(key))) {
					return { match: { filter: parseFilterTree(value, elementScope(scope, at, path)), kind: 'filter' }, op, path };
				}

				return { match: parseElementMatch(value, at, scope, path), op, path };
			}

			return { match: { condition: { kind: 'equals', value }, kind: 'condition' }, op, path };
		}
		case '$pullAll':
			if (!Array.isArray(value)) throw invalid(`$pullAll requires an array argument but was given a ${bsonType(value)}`);

			return parsedFrom({ op, path, values: value }, value);
		case '$rename': {
			if (typeof value !== 'string') throw new ClauseError('RenameTarget', at, `The 'to' field for $rename must be a string: ${key}: ${bsonText(value)}`);
			if (path.segments.some(isPositionalSegment)) throw new ClauseError('RenameTarget', at, `The source field for $rename may not be dynamic: ${key}`);

			const to = parsePath(value, 'update', { resolve: options.resolve });

			assertRenameTarget(path, to);

			return { op, path, to };
		}
		case '$unset':
			return { op, path, value };
	}
}

/**
 * `raw`, an object of operators, read as an update as mongod 8.0 reads one: refuses an operator outside
 * `UPDATE_OPERATORS` or beside a field, a clause that isn't an object, operands of the wrong shape, two paths that
 * conflict, a `$rename` to no string or along its own path, and array filters that are missing, unused, given twice
 * or misnamed. `{}` is refused: mongod reads it as a replacement, the row replaced with an empty one. With `flatten`,
 * each entry is read as `shapedEntries` reads it, and the statement writes back as read.
 */
export function parseOperatorUpdate(raw: Record<string, unknown>, options: OperatorParseOptions): OperatorUpdateTree {
	// mongod reads the array filters before the statement: their own refusals come first.
	const arrayFilters = readArrayFilters(options.arrayFilters ?? []);
	const keys = Object.keys(raw);
	const operators = keys.filter(key => key.startsWith('$')).length;

	if (operators > 0 && operators < keys.length) {
		const offending = keys.find(key => key.startsWith('$') !== keys[0]!.startsWith('$'))!;

		throw new ClauseError('MixedOperators', '', `An update mixes operators with fields: '${offending}' beside '${keys[0]}'`);
	}
	if (keys.length === 0) throw new ClauseError('InvalidClause', '', 'An empty update replaces the row with an empty one: an update of operators names at least one');
	if (operators === 0) throw new ClauseError('InvalidClause', '', 'Update document requires atomic operators');

	const clauses = ownEntries(raw).map(([op, clause]) => parseClause(op, clause, options));

	assertNoConflicts(clauses);

	return parsedFrom({ arrayFilters: parseArrayFilters(clauses, raw, options, arrayFilters), clauses, form: 'operators', kind: 'update' }, options.flatten ? readStatement(raw, clauses) : raw);
}

/**
 * Each array filter of `raw` read on its own, with the refusals that need no statement: an object each (`null` or
 * `undefined` passed over, as mongod does, a skipped node in its place), one top-level identifier each, a valid and distinct one, and a filter of the array-filter
 * grammar (no `$expr`, `$where`, `$text`, `$jsonSchema` or `$near`). `resolveFor` gives the schema's reading of an identifier's fields, which only the statement's paths
 * tell.
 */
export function readArrayFilters(raw: readonly unknown[], resolveFor?: (identifier: string) => SegmentResolver): ArrayFilterEntry[] {
	const nodes: ArrayFilterEntry[] = [];
	const identifiers = new Set<string>();

	for (const [index, filter] of raw.entries()) {
		const at = `arrayFilters.${index}`;

		// mongod passes a null array filter over (the driver sends undefined as null): it filters nothing, and an
		// identifier it can't define stays missing. Its node keeps its place, so the list writes back as given.
		if (filter === null || filter === undefined) {
			nodes.push({ kind: 'skipped', value: filter });
			continue;
		}
		if (!isPlainObject(filter)) throw new ClauseError('InvalidClause', at, 'Each array filter must be an object');

		const [identifier, other] = arrayFilterIdentifiers(filter);

		if (identifier === undefined) throw new ClauseError('InvalidIdentifier', at, 'Cannot use an expression without a top-level field name in arrayFilters');
		if (other !== undefined) throw new ClauseError('InvalidIdentifier', at, `Error parsing array filter :: caused by :: Expected a single top-level field name, found '${identifier}' and '${other}'`);
		if (!IdentifierPattern.test(identifier)) throw new ClauseError('InvalidIdentifier', at, `Error parsing array filter :: caused by :: The top-level field name must be an alphanumeric string beginning with a lowercase letter, found '${identifier}'`);
		if (identifiers.has(identifier)) throw new ClauseError('DuplicateArrayFilter', at, `Found multiple array filters with the same top-level field name ${identifier}`);

		identifiers.add(identifier);
		nodes.push(parsedFrom({ filter: parseFilterTree(filter, { at, grammar: 'arrayFilter', prefix: [], resolve: resolveFor?.(identifier) }), identifier }, filter));
	}

	return nodes;
}

/**
 * Whether `value` of a `$push` or `$addToSet` reads as modifiers rather than as one element, as mongod reads it: an
 * object holding `$each` anywhere for `$push`, first for `$addToSet`; a DBRef is an element.
 */
export function readsAsModifiers(op: '$addToSet' | '$push', value: unknown): value is Record<string, unknown> {
	if (!isPlainObject(value) || isDbRef(value)) return false;

	return op === '$push' ? Object.hasOwn(value, '$each') : Object.keys(value)[0] === '$each';
}

/** `raw` as its clauses were read: itself, or a copy holding each clause read otherwise as it was read. */
function readStatement(raw: Record<string, unknown>, clauses: readonly UpdateClause[]): Record<string, unknown> {
	const entries = ownEntries(raw);

	if (entries.every(([, clause], index) => sourceOf(clauses[index]!) === clause)) return raw;

	const read = emptyLike(raw);

	for (const [index, [op]] of entries.entries()) defineField(read, op, sourceOf(clauses[index]!));

	return read;
}
