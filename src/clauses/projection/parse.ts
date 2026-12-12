import type { ProjectionEntry, ProjectionTree } from './nodes.js';

import { ClauseError, isClauseError } from '../errors.js';
import { parseExpression, variablesInScope } from '../expression/parse.js';
import { parseElementMatch } from '../filter/parse.js';
import { META_KEYWORDS, MetaKeyword } from '../operators/projection.js';
import { FieldPath, parsePath, SegmentResolver } from '../path.js';
import { bsonText, isPathUnder, isPlainObject, joinPath, ownEntries } from '../shared/objects.js';
import { PathTrie } from '../shared/path-trie.js';
import { parsedFrom } from '../shared/raw.js';
import { numericValue } from '../shared/values.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/** An entry read before the projection's mode is known: a leaf's expression is parsed once the mode allows one. */
type Draft =
	| { entries: Draft[], key: string, kind: 'nested', path: FieldPath, raw: object }
	| { kind: 'leaf', leaf: Leaf };

interface Leaf extends ModeLeaf {
	entry?: ProjectionEntry,
	key: string
}

/** A leaf as the mode rules read it: its path, what it was given, and whether it keeps, removes, computes, or decides nothing. */
export interface ModeLeaf {
	readonly given: unknown,
	readonly path: FieldPath,
	readonly role: 'computed' | 'excluded' | 'included' | 'neutral'
}

/** Refuses `path` where it collides with a path of `earlier`, as MongoDB words it. */
export function assertNoCollision(prefix: string, earlier: PathTrie, path: string): void {
	const other = earlier.overlap(path)?.raw;

	if (other === undefined) return;

	throw new ClauseError('PathConflict', path, isPathUnder(other, path)
		? `${prefix}Path collision at ${path} remaining portion ${path.slice(other.length + 1)}`
		: `${prefix}Path collision at ${path}`);
}

/** A find projection takes one positional `.$`, kept with a truthy flag, and none beside `$elemMatch`. */
export function assertPositional(leaves: readonly (ModeLeaf & { readonly entry?: ProjectionEntry })[]): void {
	const positional = leaves.filter(({ path }) => path.segments.at(-1)?.kind === 'positional');

	if (positional.length === 0) return;
	if (positional.length > 1) throw new ClauseError('InvalidClause', positional[1]!.path.raw, 'Cannot specify more than one positional projection per query.');

	const leaf = positional[0]!;

	if (leaf.role === 'excluded') throw new ClauseError('InvalidClause', leaf.path.raw, 'positional projection cannot be used with exclusion');
	if (leaf.role !== 'included') throw new ClauseError('InvalidClause', leaf.path.raw, 'positional projection cannot be used with an expression or sub object');
	if (leaves.some(({ entry }) => entry?.kind === 'elemMatch')) throw new ClauseError('InvalidClause', leaf.path.raw, 'Cannot specify positional operator and $elemMatch.');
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

/** The path `path` collides at: a positional `a.$` keeps an element of `a`, so it collides with `a` and every path below it. */
export function collisionPathOf(path: FieldPath): string {
	return path.segments.at(-1)?.kind === 'positional' ? path.raw.slice(0, -2) : path.raw;
}

/**
 * `raw` read as a projection, as mongod 8.0 reads one. A find's (the default) takes `$meta`, `$slice`, `$elemMatch` on
 * a top-level field, and one positional `.$` (kept, never beside `$elemMatch`); an aggregation `$project` stage's
 * reads any operator object as an expression. Refuses a path collision, an empty sub-projection, exclusion beside
 * inclusion (`_id` aside), an expression in an exclusion, and an unknown operator.
 */
function isMetaExpression(value: unknown): boolean {
	return isPlainObject(value) && Object.keys(value).length === 1 && Object.hasOwn(value, '$meta');
}

function isOperatorExpression(value: unknown): boolean {
	return isPlainObject(value) && Object.keys(value)[0]?.startsWith('$') === true;
}

/** Whether a flag keeps its field, as mongod reads it: any number but zero does, `NaN` among them. */
export function keepsField(value: boolean | number): boolean {
	return Boolean(value) || Number.isNaN(value);
}

export function parseProjectionTree(raw: unknown, options: { grammar?: 'aggregation' | 'find', resolve?: SegmentResolver, variables?: readonly string[] } = {}): ProjectionTree {
	const grammar = options.grammar ?? 'find';
	const isStage = grammar === 'aggregation';
	const prefix = isStage ? 'Invalid $project :: caused by :: ' : '';
	const invalid = (path: string, detail: string) => new ClauseError('InvalidClause', path, `${prefix}${detail}`);

	if (!isPlainObject(raw)) throw new ClauseError(isStage ? 'PipelineStage' : 'InvalidClause', '', '$project specification must be an object');
	if (Object.keys(raw).length === 0 && isStage) throw invalid('', 'projection specification must have at least one field');

	const leaves: Leaf[] = [];
	const collisions = new PathTrie();
	const read = (object: Record<string, unknown>, at: string): Draft[] => ownEntries(object).map(([key, value]): Draft => {
		const raw = joinPath(at, key);

		if (isStage) assertStageFieldPath('$project', raw);

		const path = parsePath(raw, isStage ? 'expression' : 'projection', { resolve: options.resolve });

		if (isPlainObject(value) && !Object.keys(value)[0]?.startsWith('$')) {
			if (Object.keys(value).length === 0) throw invalid(raw, `Invalid empty sub-projection: ${raw}`);

			return { entries: read(value, raw), key, kind: 'nested', path, raw: value };
		}

		const leaf = readLeaf(key, path, value, isStage, options.resolve);

		// A positional `a.$` keeps an element of `a`: it collides with `a` and with every path below it, as mongod reads it.
		const field = collisionPathOf(path);

		assertNoCollision(prefix, collisions, field);
		collisions.add(field);
		leaves.push(leaf);

		return { kind: 'leaf', leaf };
	});

	const drafts = read(raw, '');

	if (!isStage) assertPositional(leaves);

	const mode = projectionMode(leaves, isStage);

	for (const leaf of leaves) {
		if (leaf.role !== 'computed') continue;

		try {
			leaf.entry = { expression: parseExpression(leaf.given, { at: leaf.path.raw, resolve: options.resolve, variables: variablesInScope(options.variables) }), key: leaf.key, kind: 'expression', path: leaf.path };
		} catch (error) {
			if (isStage && isClauseError(error) && error.code === 'UnknownOperator') {
				throw new ClauseError('UnknownOperator', error.path, `${prefix}Unknown expression ${error.detail.replace(/^Unrecognized expression '(.*)'$/, '$1')}`);
			}
			throw error;
		}
	}

	return parsedFrom({ entries: drafts.map(settle), grammar, kind: 'projection', mode }, raw);
}

/**
 * The mode `leaves` give a projection, as mongod reads it: the first leaf that decides (keeping or removing a field,
 * or computing one; `_id` and a find's `$slice`, `$elemMatch` and `$meta` deciding nothing), or, none deciding, a
 * stage's `$meta` (an inclusion), then `_id`. Refuses a leaf of the other mode, and a computed field in an exclusion.
 */
export function projectionMode(leaves: readonly ModeLeaf[], isStage: boolean): ProjectionTree['mode'] {
	const invalid = (path: string, detail: string) => new ClauseError('InvalidClause', path, `${isStage ? 'Invalid $project :: caused by :: ' : ''}${detail}`);
	// A stage's `$meta` is an expression, but sits beside an exclusion as a find's does, deciding nothing.
	const deciding = leaves.filter(({ given, path, role }) => role !== 'neutral' && !(role === 'computed' && isMetaExpression(given)) && (path.raw !== '_id' || role === 'computed'));
	// Nothing else deciding, a stage's $meta makes it an inclusion, as mongod reads it: `_id` alone never decides it.
	const meta = isStage ? leaves.find(({ given, role }) => role === 'computed' && isMetaExpression(given)) : undefined;
	const first = deciding[0] ?? meta ?? leaves.find(leaf => leaf.role !== 'neutral');
	const mode = first === undefined ? (isStage ? 'inclusion' : 'exclusion') : first.role === 'excluded' ? 'exclusion' : 'inclusion';

	for (const { given, path: { raw: path }, role } of deciding) {
		if (mode === 'inclusion' && role === 'excluded') throw invalid(path, `Cannot do exclusion on field ${path} in inclusion projection`);
		if (mode === 'exclusion' && role === 'included') throw invalid(path, `Cannot do inclusion on field ${path} in exclusion projection`);
		// mongod prints a bare value it can't exclude beside, and no operator expression's.
		if (mode === 'exclusion' && role === 'computed') throw invalid(path, isOperatorExpression(given) ? 'Cannot use expression other than $meta in exclusion projection' : `Cannot use an expression ${path}: ${bsonText(given)} in an exclusion projection`);
	}

	return mode;
}

function readLeaf(key: string, path: FieldPath, value: unknown, isStage: boolean, resolve?: SegmentResolver): Leaf {
	if (typeof value === 'boolean' || typeof value === 'number') {
		return { entry: { key, kind: 'flag', path, value }, given: value, key, path, role: keepsField(value) ? 'included' : 'excluded' };
	}

	const [only, ...others] = isPlainObject(value) ? Object.keys(value) : [];

	if (isStage || !isPlainObject(value) || others.length > 0) return { given: value, key, path, role: 'computed' };

	switch (only) {
		case '$elemMatch': {
			if (path.segments.length > 1) throw new ClauseError('InvalidClause', path.raw, 'Cannot use $elemMatch projection on a nested field.');

			const operand = value['$elemMatch'];

			if (!isPlainObject(operand)) throw new ClauseError('InvalidClause', path.raw, `elemMatch: Invalid argument, object required, but got ${typeof operand === 'number' ? 'int' : typeof operand}`);

			const match = parseElementMatch(operand, joinPath(path.raw, '$elemMatch'), { at: path.raw, grammar: 'filter', prefix: [], resolve }, path);

			return { entry: parsedFrom({ key, kind: 'elemMatch', match, path }, value), given: value, key, path, role: 'neutral' };
		}
		case '$meta': {
			const keyword = value['$meta'];

			if (!(META_KEYWORDS as readonly unknown[]).includes(keyword)) throw new ClauseError('InvalidOperand', path.raw, `Unsupported $meta field: ${String(keyword)}`);

			return { entry: parsedFrom({ key, keyword: keyword as MetaKeyword, kind: 'meta', path }, value), given: value, key, path, role: 'neutral' };
		}
		case '$slice': {
			const slice = value['$slice'];
			const pair = Array.isArray(slice) ? slice.map(numericValue) : [];
			const isNumber = numericValue(slice) !== undefined;
			const isPair = pair.length === 2 && pair.every(item => item !== undefined) && pair[1]! > 0;

			if (!isNumber && !isPair) {
				throw new ClauseError('InvalidOperand', path.raw, Array.isArray(slice) ? 'First argument to $slice must be an array, but is of type: int' : `Invalid $slice syntax. The given syntax ${bsonText(value)} did not match the find() syntax`);
			}

			return { entry: parsedFrom({ key, kind: 'slice', path, value: slice as [number, number] | number }, value), given: value, key, path, role: 'neutral' };
		}
		default: return { given: value, key, path, role: 'computed' };
	}
}

function settle(draft: Draft): ProjectionEntry {
	return draft.kind === 'nested' ? parsedFrom({ entries: draft.entries.map(settle), key: draft.key, kind: 'nested', path: draft.path }, draft.raw) : draft.leaf.entry!;
}
