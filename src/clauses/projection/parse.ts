import type { ProjectionEntry, ProjectionTree } from './nodes.js';

import { ClauseError, isClauseError } from '../errors.js';
import { parseExpression } from '../expression/parse.js';
import { parseFilterTree } from '../filter/parse.js';
import { bsonText, isPathUnder, isPlainObject, joinPath, ownEntries, pathsOverlap } from '../helpers.js';
import { META_KEYWORDS, MetaKeyword } from '../operators/projection.js';
import { FieldPath, parsePath, SegmentResolver } from '../path.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/** An entry read before the projection's mode is known: a leaf's expression is parsed once the mode allows one. */
type Draft =
	| { entries: Draft[], key: string, kind: 'nested', path: FieldPath, raw: object }
	| { kind: 'leaf', leaf: Leaf };

interface Leaf {
	entry?: ProjectionEntry,
	given: unknown,
	key: string,
	path: FieldPath,
	role: 'computed' | 'excluded' | 'included' | 'neutral'
}

/** Refuses `path` where it collides with one of `earlier`, as MongoDB words it. */
export function assertNoCollision(prefix: string, earlier: readonly string[], path: string): void {
	const other = earlier.find(each => pathsOverlap(each, path));

	if (other === undefined) return;

	throw new ClauseError('PathConflict', path, isPathUnder(other, path)
		? `${prefix}Path collision at ${path} remaining portion ${path.slice(other.length + 1)}`
		: `${prefix}Path collision at ${path}`);
}

/** Refuses a `$`-prefixed, empty or unsafe segment of a stage's field path, in MongoDB's words. */
export function assertStageFieldPath(stage: string, path: string): void {
	const prefix = `Invalid ${stage} :: caused by :: Consider using $getField or $setField for a field path with '.' or '$'. :: caused by :: `;

	for (const segment of path.split('.')) {
		if (segment === '') throw new ClauseError('PipelineField', path, `${prefix}FieldPath field names may not be empty strings.`);
		if (segment.startsWith('$')) throw new ClauseError('PipelineField', path, `${prefix}FieldPath field names may not start with '$', given '${segment}'.`);
		if (isUnsafeKey(segment)) throw new ClauseError('UnsafeKey', path, `Invalid ${stage} :: caused by :: a field may not be named '${segment}'`);
	}
}

/**
 * `raw` read as a projection. A find's (the default) takes `$meta`, `$slice`, `$elemMatch` and a trailing `.$`; an
 * aggregation `$project` stage's reads any operator object as an expression. Refuses what MongoDB refuses reading
 * one: a path collision, an empty sub-projection, exclusion beside inclusion (`_id` aside), an expression in an
 * exclusion, and an unknown operator.
 */
export function parseProjectionTree(raw: unknown, options: { grammar?: 'aggregation' | 'find', resolve?: SegmentResolver } = {}): ProjectionTree {
	const grammar = options.grammar ?? 'find';
	const isStage = grammar === 'aggregation';
	const prefix = isStage ? 'Invalid $project :: caused by :: ' : '';
	const invalid = (path: string, detail: string) => new ClauseError('InvalidClause', path, `${prefix}${detail}`);

	if (!isPlainObject(raw)) throw new ClauseError(isStage ? 'PipelineStage' : 'InvalidClause', '', '$project specification must be an object');
	if (Object.keys(raw).length === 0 && isStage) throw invalid('', 'projection specification must have at least one field');

	const leaves: Leaf[] = [];
	const read = (object: Record<string, unknown>, at: string): Draft[] => ownEntries(object).map(([key, value]): Draft => {
		const raw = joinPath(at, key);

		if (isStage) assertStageFieldPath('$project', raw);

		const path = parsePath(raw, isStage ? 'expression' : 'projection', { resolve: options.resolve });

		if (isPlainObject(value) && !Object.keys(value)[0]?.startsWith('$')) {
			if (Object.keys(value).length === 0) throw invalid(raw, `Invalid empty sub-projection: ${raw}`);

			return { entries: read(value, raw), key, kind: 'nested', path, raw: value };
		}

		const leaf = readLeaf(key, path, value, isStage, options.resolve);

		assertNoCollision(prefix, leaves.map(other => other.path.raw), raw);
		leaves.push(leaf);

		return { kind: 'leaf', leaf };
	});

	const drafts = read(raw, '');
	const deciding = leaves.filter(({ path, role }) => role !== 'neutral' && (path.raw !== '_id' || role === 'computed'));
	const first = deciding[0] ?? leaves.find(leaf => leaf.role !== 'neutral');
	const mode = first === undefined ? (isStage ? 'inclusion' : 'exclusion') : first.role === 'excluded' ? 'exclusion' : 'inclusion';

	for (const { given, path: { raw: path }, role } of deciding) {
		if (mode === 'inclusion' && role === 'excluded') throw invalid(path, `Cannot do exclusion on field ${path} in inclusion projection`);
		if (mode === 'exclusion' && role === 'included') throw invalid(path, `Cannot do inclusion on field ${path} in exclusion projection`);
		if (mode === 'exclusion' && role === 'computed') throw invalid(path, `Cannot use an expression ${path}: ${bsonText(given)} in an exclusion projection`);
	}

	for (const leaf of leaves) {
		if (leaf.role !== 'computed') continue;

		try {
			leaf.entry = { expression: parseExpression(leaf.given, { at: leaf.path.raw, resolve: options.resolve }), key: leaf.key, kind: 'expression', path: leaf.path };
		} catch (error) {
			if (isStage && isClauseError(error) && error.code === 'UnknownOperator') {
				throw new ClauseError('UnknownOperator', error.path, `${prefix}Unknown expression ${error.detail.replace(/^Unrecognized expression '(.*)'$/, '$1')}`);
			}
			throw error;
		}
	}

	return { entries: drafts.map(settle), grammar, kind: 'projection', mode, raw };
}

function readLeaf(key: string, path: FieldPath, value: unknown, isStage: boolean, resolve?: SegmentResolver): Leaf {
	if (typeof value === 'boolean' || typeof value === 'number') {
		return { entry: { key, kind: 'flag', path, value }, given: value, key, path, role: value ? 'included' : 'excluded' };
	}

	const [only, ...others] = isPlainObject(value) ? Object.keys(value) : [];

	if (isStage || !isPlainObject(value) || others.length > 0) return { given: value, key, path, role: 'computed' };

	switch (only) {
		case '$elemMatch': {
			const filter = parseFilterTree(value['$elemMatch'], { at: joinPath(path.raw, '$elemMatch'), grammar: 'filter', prefix: path.raw.split('.'), resolve });

			return { entry: { filter, key, kind: 'elemMatch', path, raw: value }, given: value, key, path, role: 'included' };
		}
		case '$meta': {
			const keyword = value['$meta'];

			if (!(META_KEYWORDS as readonly unknown[]).includes(keyword)) throw new ClauseError('InvalidOperand', path.raw, `Unsupported argument to $meta: ${bsonText(keyword)}`);

			return { entry: { key, keyword: keyword as MetaKeyword, kind: 'meta', path, raw: value }, given: value, key, path, role: 'neutral' };
		}
		case '$slice': {
			const slice = value['$slice'];

			if (typeof slice !== 'number' && !(Array.isArray(slice) && slice.length === 2 && slice.every(item => typeof item === 'number'))) {
				throw new ClauseError('InvalidOperand', path.raw, '$slice takes a number or an array of two numbers');
			}

			return { entry: { key, kind: 'slice', path, raw: value, value: slice as [number, number] | number }, given: value, key, path, role: 'neutral' };
		}
		default: return { given: value, key, path, role: 'computed' };
	}
}

function settle(draft: Draft): ProjectionEntry {
	return draft.kind === 'nested' ? { entries: draft.entries.map(settle), key: draft.key, kind: 'nested', path: draft.path, raw: draft.raw } : draft.leaf.entry!;
}
