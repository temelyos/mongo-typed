import type { ExpressionNode } from '../expression/nodes.js';
import type { PipelineUpdateTree, StageField, StageNode } from './nodes.js';

import { ClauseError, isClauseError } from '../errors.js';
import { constantOf } from '../expression/constant.js';
import { parseExpression, variablesInScope } from '../expression/parse.js';
import { isStage, isUpdateStage, STAGES, StageSpec, UpdateStageName } from '../operators/stage.js';
import { FieldPath, parsePath, SegmentResolver } from '../path.js';
import { assertNoCollision, assertStageFieldPath, parseProjectionTree } from '../projection/parse.js';
import { bsonText, bsonType, isPlainObject, joinPath, ownEntries } from '../shared/objects.js';
import { PathTrie } from '../shared/path-trie.js';
import { parsedFrom } from '../shared/raw.js';
import { assertRowFields, assertRowValue, valueKind } from '../shared/values.js';
import { stageConstants } from './constants.js';

/**
 * Refuses a constant `stage` stores where the row can't hold it: a `$`-prefixed key in the row's `_id`, and, where the
 * constant replaces the row, a field of the row named `__proto__`, `constructor` or `prototype` or with a leading `$`,
 * as `parseDocument` refuses them.
 */
export function assertStoredConstants(stage: StageNode): void {
	for (const { path, value } of stageConstants(stage)) assertRowValue(path, value);

	if (stage.op !== '$replaceRoot' && stage.op !== '$replaceWith') return;

	for (const row of rootConstants(stage.op === '$replaceRoot' ? stage.newRoot : stage.value)) {
		if (valueKind(row) === 'object') assertRowFields(row as object, stage.op === '$replaceRoot' ? 'newRoot' : '', true);
	}
}

function parseFields(name: '$addFields' | '$set', spec: Record<string, unknown>, stageExpression: (value: unknown, prefix: string, at: string) => ExpressionNode, resolve?: SegmentResolver): StageField[] {
	const written = new PathTrie();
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

		const path = stagePath(raw, resolve);

		if (isPlainObject(value) && keys.length > 0 && !keys.some(each => each.startsWith('$'))) return parsedFrom({ entries: collect(value, raw), key, kind: 'nested', path }, value);

		const earlier = written.overlap(raw);

		if (earlier !== undefined) throw invalid('PathConflict', raw, `specification contains two conflicting paths. Cannot specify both '${raw}' and '${earlier.raw}': ${bsonText(spec)}`);

		const expression = stageExpression(value, `Invalid ${name} :: caused by :: `, raw);

		written.add(raw);

		return { key, kind: 'value', path, value: expression };
	});

	return collect(spec, '');
}

/**
 * `raw` read as an update pipeline, stage by stage, as mongod 8.0 reads one, in its words: a stage of one field naming
 * a stage an update takes, each refused as mongod refuses it. An empty pipeline changes nothing, which mongod takes.
 */
export function parsePipelineUpdate(raw: readonly unknown[], options: { arrayFilters?: readonly unknown[], resolve?: SegmentResolver, variables?: readonly string[] }): PipelineUpdateTree {
	// A null or undefined array filter mongod passes over, so only a filter counts.
	if (options.arrayFilters?.some(filter => filter !== null && filter !== undefined)) throw new ClauseError('PipelineStage', '', 'arrayFilters may not be specified for pipeline-style updates');
	if (!raw.every(isPlainObject)) throw new ClauseError('PipelineStage', '', 'Each element of the \'pipeline\' array must be an object');

	return parsedFrom({ form: 'pipeline', kind: 'update', stages: raw.map((stage, index) => parseStage(stage as Record<string, unknown>, index, options.resolve, variablesInScope(options.variables))) }, raw);
}

function parseStage(stage: Record<string, unknown>, index: number, resolve?: SegmentResolver, variables?: ReadonlySet<string>): StageNode {
	const [name, ...others] = Object.keys(stage);
	const at = String(index);

	if (name === undefined || others.length > 0) throw new ClauseError('PipelineStage', at, 'A pipeline stage specification object must contain exactly one field.');

	if (!isUpdateStage(name)) {
		if (!isStage(name)) throw new ClauseError('PipelineStage', at, `Unrecognized pipeline stage name: '${name}'`);

		const spec: StageSpec = STAGES[name];

		throw new ClauseError('PipelineStage', at, spec.refusal ?? `${spec.readsAs ?? name} is not allowed to be used within an update`);
	}

	const spec = stage[name];
	// Read within the stage, every position relative to it; the stage's own, `0.$set`, goes before each below.
	const stageExpression = (value: unknown, prefix: string, within: string): ExpressionNode => {
		try {
			return parseExpression(value, { at: within, resolve, variables });
		} catch (error) {
			if (isClauseError(error) && (error.code === 'UnknownOperator' || error.code === 'UndefinedVariable')) throw new ClauseError(error.code, error.path, `${prefix}${error.detail}`);
			throw error;
		}
	};

	try {
		const node = parseStageSpec(name, spec, stage, stageExpression, resolve);

		assertStoredConstants(node);

		return node;
	} catch (error) {
		if (!isClauseError(error)) throw error;
		throw new ClauseError(error.code, error.path === '' ? `${at}.${name}` : `${at}.${name}.${error.path}`, error.detail);
	}
}

/** The stage `name` of `spec`, each refusal at its position within the stage. */
function parseStageSpec(name: UpdateStageName, spec: unknown, stage: Record<string, unknown>, stageExpression: (value: unknown, prefix: string, within: string) => ExpressionNode, resolve?: SegmentResolver): StageNode {
	switch (name) {
		case '$addFields':
		case '$set':
			if (!isPlainObject(spec)) throw new ClauseError('PipelineStage', '', `${name} specification stage must be an object, got ${bsonType(spec)}`);

			return parsedFrom({ fields: parseFields(name, spec, stageExpression, resolve), op: name }, stage);
		case '$project':
			return parsedFrom({ op: name, projection: parseProjectionTree(spec, { grammar: 'aggregation', resolve }) }, stage);
		case '$replaceRoot': {
			if (!isPlainObject(spec)) throw new ClauseError('PipelineStage', '', `expected an object as specification for $replaceRoot stage, got ${bsonType(spec)}`);

			const unknown = Object.keys(spec).find(key => key !== 'newRoot');

			if (unknown !== undefined) throw new ClauseError('PipelineStage', unknown, `BSON field '$replaceRoot.${unknown}' is an unknown field.`);
			if (!Object.hasOwn(spec, 'newRoot')) throw new ClauseError('PipelineStage', '', 'BSON field \'$replaceRoot.newRoot\' is missing but a required field');

			return parsedFrom({ newRoot: stageExpression(spec['newRoot'], '', 'newRoot'), op: name }, stage);
		}
		case '$replaceWith':
			return parsedFrom({ op: name, value: stageExpression(spec, '', '') }, stage);
		case '$unset': {
			if (typeof spec !== 'string' && !Array.isArray(spec)) throw new ClauseError('PipelineStage', '', '$unset specification must be a string or an array');
			if (Array.isArray(spec) && spec.length === 0) throw new ClauseError('PipelineStage', '', '$unset specification must be a string or an array with at least one field');
			if (Array.isArray(spec) && spec.some(path => typeof path !== 'string')) throw new ClauseError('PipelineStage', '', '$unset specification must be a string or an array containing only string values');

			const paths = new PathTrie();
			const given = [spec].flat() as string[];

			for (const path of given) {
				if (path === '') throw new ClauseError('PipelineField', '', 'Invalid $unset :: caused by :: FieldPath cannot be constructed with empty string');

				assertStageFieldPath('$unset', path);
				assertNoCollision('Invalid $unset :: caused by :: ', paths, path);
				paths.add(path);
			}

			return parsedFrom({ op: name, paths: given.map(path => stagePath(path, resolve)), spec: spec as readonly string[] | string }, stage);
		}
	}
}

/** The constants that make the row whole where `node` replaces it: itself, or the documents `$mergeObjects` merges. */
function rootConstants(node: ExpressionNode): unknown[] {
	const constant = constantOf(node);

	if (constant) return [constant.value];
	if (node.kind === 'operator' && node.op === '$mergeObjects') return node.args.flatMap(rootConstants);

	return [];
}

function stagePath(raw: string, resolve?: SegmentResolver): FieldPath {
	return parsePath(raw, 'expression', { resolve });
}
