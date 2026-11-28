import type { ExpressionNode } from '../expression/nodes.js';
import type { ArrayFilterNode, OperatorUpdateTree, PipelineUpdateTree, StageField, StageNode, UpdateClause, UpdateEntry, UpdateTree } from './nodes.js';

import { ClauseError, isClauseError } from '../errors.js';
import { parseExpression } from '../expression/parse.js';
import { parseElementMatch, parseFilterTree } from '../filter/parse.js';
import { bsonText, bsonType, isPlainObject, joinPath, ownEntries, pathsOverlap } from '../helpers.js';
import { assertLiteral, isDbRef } from '../literal.js';
import { isStage, isUpdateStage, STAGES, StageSpec } from '../operators/stage.js';
import { isUpdateOperator, PUSH_MODIFIERS } from '../operators/update.js';
import { FieldPath, IdentifierPattern, parsePath, Segment, SegmentResolver } from '../path.js';
import { assertNoCollision, assertStageFieldPath, parseProjectionTree } from '../projection/parse.js';

export interface UpdateParseOptions {
	arrayFilters?: readonly unknown[],
	resolve?: SegmentResolver
}

const logical = new Set(['$and', '$nor', '$or']);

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

function assertNoConflicts(clauses: readonly UpdateClause[]): void {
	const written = clauses.flatMap(clause => clause.entries.flatMap(entry => (entry.op === '$rename' ? [entry.path.raw, entry.to.raw] : [entry.path.raw])));

	for (const [index, path] of written.entries()) {
		for (const earlier of written.slice(0, index)) {
			const at = statementConflict(earlier, path);

			if (at !== undefined) throw new ClauseError('PathConflict', path, `Updating the path '${path}' would create a conflict at '${at}'`);
		}
	}
}

function isFilteredSegment(segment: string): boolean {
	return /^\$\[\w*\]$/.test(segment);
}

function isNumeric(value: unknown): boolean {
	return typeof value === 'number' || typeof value === 'bigint' || (typeof value === 'object' && value !== null && !Array.isArray(value) && !isPlainObject(value) && !(value instanceof Date) && !(value instanceof RegExp));
}

function isPositionalSegment(segment: Segment): boolean {
	return segment.kind === 'all' || segment.kind === 'filtered' || segment.kind === 'positional';
}

/** The array path each `$[identifier]` of `clauses` first sits below. */
function listsByIdentifier(clauses: readonly UpdateClause[]): Map<string, { path: string, segments: readonly string[] }> {
	const lists = new Map<string, { path: string, segments: readonly string[] }>();

	for (const { entries } of clauses) {
		for (const { path } of entries) {
			const read: string[] = [];

			for (const segment of path.segments) {
				if (segment.kind === 'filtered' && !lists.has(segment.identifier)) lists.set(segment.identifier, { path: path.raw, segments: [...read] });
				if (segment.kind !== 'all' && segment.kind !== 'filtered' && segment.kind !== 'positional') read.push(segment.text);
			}
		}
	}

	return lists;
}

function parseArrayFilters(clauses: readonly UpdateClause[], update: object, options: UpdateParseOptions): ArrayFilterNode[] {
	const given = options.arrayFilters ?? [];
	const lists = listsByIdentifier(clauses);
	const nodes: ArrayFilterNode[] = [];

	for (const [index, raw] of given.entries()) {
		if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', `arrayFilters.${index}`, 'Each array filter must be an object');

		const [identifier, other] = arrayFilterIdentifiers(raw);

		if (identifier === undefined) throw new ClauseError('InvalidIdentifier', `arrayFilters.${index}`, 'Cannot use an expression without a top-level field name in arrayFilters');
		if (other !== undefined) throw new ClauseError('InvalidIdentifier', `arrayFilters.${index}`, `Error parsing array filter :: caused by :: Expected a single top-level field name, found '${identifier}' and '${other}'`);
		if (!IdentifierPattern.test(identifier)) throw new ClauseError('InvalidIdentifier', `arrayFilters.${index}`, `Error parsing array filter :: caused by :: The top-level field name must be an alphanumeric string beginning with a lowercase letter, found '${identifier}'`);
		if (nodes.some(node => node.identifier === identifier)) throw new ClauseError('DuplicateArrayFilter', `arrayFilters.${index}`, `Found multiple array filters with the same top-level field name ${identifier}`);

		const list = lists.get(identifier);
		const resolve: SegmentResolver | undefined = options.resolve && ((prefix, text) => {
			if (prefix.length === 0) return { isDeclared: true, kind: 'field' };

			return options.resolve!(list ? [...list.segments, ...prefix.slice(1)] : prefix, text);
		});

		nodes.push({ filter: parseFilterTree(raw, { at: `arrayFilters.${index}`, grammar: 'arrayFilter', prefix: [], resolve }), identifier, raw });
	}

	for (const { entries } of clauses) {
		for (const entry of entries) {
			for (const path of entry.op === '$rename' ? [entry.path, entry.to] : [entry.path]) {
				for (const segment of path.segments) {
					if (segment.kind === 'filtered' && !nodes.some(node => node.identifier === segment.identifier)) {
						throw new ClauseError('MissingArrayFilter', path.raw, `No array filter found for identifier '${segment.identifier}' in path '${path.raw}'`);
					}
				}
			}
		}
	}

	const unused = nodes.find(node => !lists.has(node.identifier));

	if (unused) throw new ClauseError('UnusedArrayFilter', '', `The array filter for identifier '${unused.identifier}' was not used in the update ${bsonText(update)}`);

	return nodes;
}

function parseClause(op: string, clause: unknown, options: UpdateParseOptions): UpdateClause {
	if (!isUpdateOperator(op)) throw new ClauseError('UnknownOperator', op, `Unknown modifier: ${op}. Expected a valid update modifier or pipeline-style update specified as an array`);

	if (!isPlainObject(clause)) {
		throw new ClauseError('InvalidClause', op, `Modifiers operate on fields but we found type ${bsonType(clause)} instead. For example: {$mod: {<field>: ...}} not {${op}: ${bsonText(clause)}}`);
	}

	return { entries: ownEntries(clause).map(([key, value]) => parseEntry(op, key, value, options)), op, raw: clause };
}

function parseEntry(op: UpdateClause['op'], key: string, value: unknown, options: UpdateParseOptions): UpdateEntry {
	const path = parsePath(key, 'update', { resolve: options.resolve });
	const at = key;
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);

	switch (op) {
		case '$addToSet':
		case '$push': {
			if (!isPlainObject(value) || isDbRef(value) || !Object.hasOwn(value, '$each')) {
				assertLiteral(value, at);

				return { form: 'one', op, path, value };
			}

			const allowed: readonly string[] = op === '$push' ? PUSH_MODIFIERS : ['$each'];
			const modifiers = ownEntries(value).map(([name, modifier]) => {
				if (!allowed.includes(name)) throw invalid(`Unrecognized clause in ${op}: ${name}`);

				return { key: name, value: modifier };
			});
			const each = value['$each'];

			if (!Array.isArray(each)) throw invalid(`The argument to $each in ${op} must be an array but it was of type: ${bsonType(each)}`);
			for (const { key: name, value: modifier } of modifiers) {
				if ((name === '$position' || name === '$slice') && !Number.isInteger(modifier)) throw invalid(`The value for ${name} must be an integer value`);
				if (name === '$sort' && modifier !== 1 && modifier !== -1 && !isPlainObject(modifier)) throw invalid('The $sort is invalid: use 1/-1 to sort the whole element, or {field:1/-1} to sort embedded fields');
			}
			assertLiteral(each, joinPath(at, '$each'));

			return { each, form: 'each', modifiers, op, path, raw: value };
		}
		case '$bit': {
			const [operation, ...others] = isPlainObject(value) ? Object.keys(value) : [];

			if (operation === undefined || others.length > 0 || !['and', 'or', 'xor'].includes(operation) || !isNumeric((value as Record<string, unknown>)[operation])) {
				throw invalid(`The $bit modifier takes one of and, or, xor with an integer: {${key}: ${bsonText(value)}}`);
			}

			return { op, path, value };
		}
		case '$currentDate':
			if (typeof value !== 'boolean' && !(isPlainObject(value) && Object.keys(value).length === 1 && (value['$type'] === 'date' || value['$type'] === 'timestamp'))) {
				throw invalid(`${key} is not valid type for $currentDate. Please use a boolean ('true') or a $type expression ({$type: 'timestamp/date'}).`);
			}

			return { op, path, value };
		case '$inc':
		case '$mul':
			if (!isNumeric(value)) throw invalid(`Cannot ${op === '$inc' ? 'increment' : 'multiply'} with non-numeric argument: {${key}: ${bsonText(value)}}`);

			return { op, path, value };
		case '$max':
		case '$min':
		case '$set':
		case '$setOnInsert':
			assertLiteral(value, at);

			return { op, path, value };
		case '$pop':
			if (value !== 1 && value !== -1) throw invalid(`$pop expects 1 or -1, found: ${bsonText(value)}`);

			return { op, path, value };
		case '$pull': {
			const scope = { at, grammar: 'filter' as const, prefix: [], resolve: options.resolve };

			if (isPlainObject(value) && !isDbRef(value)) return { match: parseElementMatch(value, at, scope, path), op, path };

			assertLiteral(value, at);

			return { match: { condition: { kind: 'equals', value }, kind: 'condition' }, op, path };
		}
		case '$pullAll':
			if (!Array.isArray(value)) throw invalid(`$pullAll requires an array argument but was given a ${bsonType(value)}`);
			assertLiteral(value, at);

			return { op, path, raw: value, values: value };
		case '$rename': {
			if (typeof value !== 'string') throw new ClauseError('RenameTarget', at, `The 'to' field for $rename must be a string: ${key}: ${bsonText(value)}`);

			const to = parsePath(value, 'update', { resolve: options.resolve });

			if ([...path.segments, ...to.segments].some(isPositionalSegment)) throw new ClauseError('RenameTarget', at, `The source and target field for $rename may not be dynamic array elements: ${key}: ${bsonText(value)}`);
			if (value === key) throw new ClauseError('RenameTarget', at, `The source and target field for $rename must differ: ${key}: ${bsonText(value)}`);
			if (pathsOverlap(key, value)) throw new ClauseError('RenameTarget', at, `The source and target field for $rename must not be on the same path: ${key}: ${bsonText(value)}`);

			return { op, path, to };
		}
		case '$unset':
			return { op, path, value };
	}
}

function parsePipeline(raw: readonly unknown[], options: UpdateParseOptions): PipelineUpdateTree {
	if (!raw.some(stage => isPlainObject(stage) && Object.keys(stage)[0]?.startsWith('$'))) throw new ClauseError('PipelineStage', '', 'Update document requires atomic operators');
	if (options.arrayFilters && options.arrayFilters.length > 0) throw new ClauseError('PipelineStage', '', 'arrayFilters may not be specified for pipeline-style updates');
	if (!raw.every(isPlainObject)) throw new ClauseError('PipelineStage', '', 'Each element of the \'pipeline\' array must be an object');

	return { form: 'pipeline', kind: 'update', raw, stages: raw.map((stage, index) => parseStage(stage as Record<string, unknown>, index, options)) };
}

function parseStage(stage: Record<string, unknown>, index: number, options: UpdateParseOptions): StageNode {
	const [name, ...others] = Object.keys(stage);
	const at = String(index);

	if (name === undefined || others.length > 0) throw new ClauseError('PipelineStage', at, 'A pipeline stage specification object must contain exactly one field.');

	if (!isUpdateStage(name)) {
		if (!isStage(name)) throw new ClauseError('PipelineStage', at, `Unrecognized pipeline stage name: '${name}'`);

		const spec: StageSpec = STAGES[name];

		throw new ClauseError('PipelineStage', at, `${spec.readsAs ?? name} is not allowed to be used within an update`);
	}

	const spec = stage[name];
	const stageExpression = (value: unknown, prefix: string): ExpressionNode => {
		try {
			return parseExpression(value, { at, resolve: options.resolve });
		} catch (error) {
			if (isClauseError(error) && error.code === 'UnknownOperator') throw new ClauseError(error.code, error.path, `${prefix}${error.detail}`);
			throw error;
		}
	};

	switch (name) {
		case '$addFields':
		case '$set': {
			if (!isPlainObject(spec)) throw new ClauseError('PipelineStage', at, `${name} specification stage must be an object, got ${bsonType(spec)}`);

			const written: string[] = [];
			const invalid = (code: 'PathConflict' | 'PipelineField', path: string, detail: string) => new ClauseError(code, path, `Invalid ${name} :: caused by :: ${detail}`);
			const collect = (fields: Record<string, unknown>, prefix: string): StageField[] => ownEntries(fields).map(([key, value]): StageField => {
				if (prefix && key.includes('.')) throw invalid('PipelineField', joinPath(prefix, key), `cannot use dotted field name '${key}' in a sub object: ${bsonText(spec)}`);
				if (key === '') throw invalid('PipelineField', prefix, prefix ? 'FieldPath must not end with a \'.\'.' : 'FieldPath cannot be constructed with empty string');

				const raw = joinPath(prefix, key);

				assertStageFieldPath(name, raw);

				const keys = isPlainObject(value) ? Object.keys(value) : [];

				if (keys.length > 1 && keys.some(each => each.startsWith('$'))) {
					throw invalid('PipelineField', raw, `an expression specification must contain exactly one field, the name of the expression. Found ${keys.length} fields in ${bsonText(value)}, while parsing object ${bsonText(spec)}`);
				}

				const path = stagePath(raw, options.resolve);

				if (isPlainObject(value) && keys.length > 0 && !keys.some(each => each.startsWith('$'))) return { entries: collect(value, raw), key, kind: 'nested', path, raw: value };

				const earlier = written.find(other => pathsOverlap(other, raw));

				if (earlier !== undefined) throw invalid('PathConflict', raw, `specification contains two conflicting paths. Cannot specify both '${raw}' and '${earlier}': ${bsonText(spec)}`);

				const expression = stageExpression(value, `Invalid ${name} :: caused by :: `);

				written.push(raw);

				return { key, kind: 'value', path, value: expression };
			});

			return { fields: collect(spec, ''), op: name, raw: stage };
		}
		case '$project':
			return { op: name, projection: parseProjectionTree(spec, { grammar: 'aggregation', resolve: options.resolve }), raw: stage };
		case '$replaceRoot': {
			if (!isPlainObject(spec)) throw new ClauseError('PipelineStage', at, `expected an object as specification for $replaceRoot stage, got ${bsonType(spec)}`);

			const unknown = Object.keys(spec).find(key => key !== 'newRoot');

			if (unknown !== undefined) throw new ClauseError('PipelineStage', at, `BSON field '$replaceRoot.${unknown}' is an unknown field.`);
			if (!Object.hasOwn(spec, 'newRoot')) throw new ClauseError('PipelineStage', at, 'BSON field \'$replaceRoot.newRoot\' is missing but a required field');

			return { newRoot: stageExpression(spec['newRoot'], ''), op: name, raw: stage };
		}
		case '$replaceWith':
			return { op: name, raw: stage, value: stageExpression(spec, '') };
		case '$unset': {
			if (typeof spec !== 'string' && !Array.isArray(spec)) throw new ClauseError('PipelineStage', at, '$unset specification must be a string or an array');
			if (Array.isArray(spec) && spec.length === 0) throw new ClauseError('PipelineStage', at, '$unset specification must be a string or an array with at least one field');
			if (Array.isArray(spec) && spec.some(path => typeof path !== 'string')) throw new ClauseError('PipelineStage', at, '$unset specification must be a string or an array containing only string values');

			const paths: string[] = [];

			for (const path of [spec].flat() as string[]) {
				if (path === '') throw new ClauseError('PipelineField', at, 'Invalid $unset :: caused by :: FieldPath cannot be constructed with empty string');

				assertStageFieldPath('$unset', path);
				assertNoCollision('Invalid $unset :: caused by :: ', paths, path);
				paths.push(path);
			}

			return { op: name, paths: paths.map(path => stagePath(path, options.resolve)), raw: stage, spec: spec as readonly string[] | string };
		}
	}
}

/**
 * `raw` read as an update: an object of operators, or a pipeline. Refuses what MongoDB refuses before it reads a row:
 * an operator outside `UPDATE_OPERATORS` or beside a field, a clause that isn't an object, operands of the wrong
 * shape, two paths that conflict, a `$rename` to no string or along its own path, and array filters that are
 * missing, unused, given twice or misnamed. A pipeline is refused stage by stage as MongoDB refuses it.
 */
export function parseUpdateTree(raw: unknown, options: UpdateParseOptions = {}): UpdateTree {
	if (Array.isArray(raw)) return parsePipeline(raw, options);
	if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', '', `An update must be an object of operators or a pipeline, got ${bsonType(raw)}`);

	const keys = Object.keys(raw);
	const operators = keys.filter(key => key.startsWith('$')).length;

	if (operators > 0 && operators < keys.length) throw new ClauseError('MixedOperators', '', `An update mixes operators with fields: ${bsonText(raw)}`);
	if (keys.length > 0 && operators === 0) throw new ClauseError('InvalidClause', '', 'Update document requires atomic operators');

	const clauses = ownEntries(raw).map(([op, clause]) => parseClause(op, clause, options));

	assertNoConflicts(clauses);

	return { arrayFilters: parseArrayFilters(clauses, raw, options), clauses, form: 'operators', kind: 'update', raw } satisfies OperatorUpdateTree;
}

function stagePath(raw: string, resolve?: SegmentResolver): FieldPath {
	return parsePath(raw, 'expression', { resolve });
}

/** Where `path` and `other`, written by one update, conflict: one is the other or lies below it, or they part at a list one reaches by `$[]`/`$[k]` and the other otherwise. */
export function statementConflict(path: string, other: string): string | undefined {
	if (pathsOverlap(path, other)) return path.length < other.length ? path : other;

	const segments = path.split('.');
	const others = other.split('.');
	const at = segments.findIndex((segment, index) => segment !== others[index]);

	if (at < 1 || at >= others.length) return undefined;

	return isFilteredSegment(segments[at]!) === isFilteredSegment(others[at]!) ? undefined : segments.slice(0, at).join('.');
}
