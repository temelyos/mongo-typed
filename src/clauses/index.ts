import type { ObjFilter } from '../filter.js';
import type { Update } from '../update.js';
import type { DocumentTree } from './document/nodes.js';
import type { ExpressionNode } from './expression/nodes.js';
import type { FilterClause, FilterTree } from './filter/nodes.js';
import type { FilterValueOptions } from './filter/transforms.js';
import type { ProjectionTree } from './projection/nodes.js';
import type { ValueSite } from './sites.js';
import type { ArrayFilterEntry, ArrayFilterNode, UpdateTree } from './update/nodes.js';

import { canonicalDocument, canonicalExpression, canonicalFilter, canonicalProjection, canonicalUpdate } from './canonical.js';
import { parseDocumentTree } from './document/parse.js';
import { serializeDocument } from './document/serialize.js';
import { mapDocumentTree } from './document/transforms.js';
import { ClauseError } from './errors.js';
import { parseExpression as parseExpressionNode, variablesInScope } from './expression/parse.js';
import { serializeExpression } from './expression/serialize.js';
import { andFilters, orFilters } from './filter/combine.js';
import { FilterDefer, FilterScope, parseFilterTree, withoutDeferred } from './filter/parse.js';
import { assertQueryPlan } from './filter/plan.js';
import { serializeFilter } from './filter/serialize.js';
import { mapFilterTree } from './filter/transforms.js';
import { assertTransformMatch, PathMatch } from './matcher.js';
import { FieldPath, SegmentResolver } from './path.js';
import { parseProjectionTree } from './projection/parse.js';
import { serializeProjection } from './projection/serialize.js';
import { branded, isBranded, kept } from './shared/brand.js';
import { bsonType, isPlainObject } from './shared/objects.js';
import { sourceOf } from './shared/raw.js';
import { assertDense, assertDepth, assertRowLevels, valueDepth } from './shared/walk.js';
import { withoutFilterOperator } from './structural/filters.js';
import { projectionOfPaths } from './structural/projections.js';
import { withoutUpdateOperator } from './structural/updates.js';
import { parseOperatorUpdate, readArrayFilters } from './update/operators.js';
import { parsePipelineUpdate } from './update/pipeline.js';
import { storedValues } from './update/queries.js';
import { serializeUpdate } from './update/serialize.js';
import { mapUpdateTree } from './update/transforms.js';

export type { Context, LogicalStep } from './context.js';
export type * from './document/nodes.js';
export { documentValues } from './document/queries.js';
export { CLAUSE_ERROR_CODES, ClauseError, isClauseError } from './errors.js';
export type { ClauseErrorCode } from './errors.js';
export type * from './expression/nodes.js';
export { reads } from './expression/reads.js';
export type { ExpressionReads } from './expression/reads.js';
export type * from './filter/nodes.js';
export type { FilterDefer } from './filter/parse.js';
export { equalityPins, pinnedId } from './filter/pins.js';
export type { EqualityMode, EqualityPin } from './filter/pins.js';
export { comparisons, conditionLeaves, fieldConditions, filterReads, opaqueNodes } from './filter/queries.js';
export type { Comparison, ConditionClass, ConditionLeaf, FieldCondition, FilterReads } from './filter/queries.js';
export type { FilterValueOptions } from './filter/transforms.js';
export { assertTransformMatch, pathMatcher } from './matcher.js';
export type { PathMatch, PathMatcher, PathMatcherOptions, PathRelation } from './matcher.js';
export { EXPR_META_KEYWORDS, EXPR_OPERATORS } from './operators/expression.js';
export type { ArgKind, ExprCategory, ExprOperatorName, ExprOperatorSpec } from './operators/expression.js';
export { FILTER_OPERATORS } from './operators/filter.js';
export type { FilterOperandKind, FilterOperatorName, FilterOperatorSpec } from './operators/filter.js';
export { META_KEYWORDS, PROJECTION_OPERATORS } from './operators/projection.js';
export type { MetaKeyword, ProjectionOperatorName } from './operators/projection.js';
export { STAGES, UPDATE_STAGES } from './operators/stage.js';
export type { StageName, StageSpec, UpdateStageName } from './operators/stage.js';
export { PUSH_MODIFIERS, UPDATE_OPERATORS } from './operators/update.js';
export type { UpdateOperatorName, UpdateOperatorSpec } from './operators/update.js';
export { MONGODB_VERSION } from './operators/version.js';
export type * from './path-space.js';
export { parsePath } from './path.js';
export type { FieldPath, PathGrammar, Segment, SegmentReading, SegmentResolver } from './path.js';
export type * from './projection/nodes.js';
export type { BsonEquals } from './same-value.js';
export { MAX_DEPTH } from './shared/walk.js';
export type { ValueSite } from './sites.js';
export { flatten, replaceClauses, split } from './structural/filters.js';
export type { ClauseSite, DeferredPart, FieldClause, FilterSplit, SplitOptions } from './structural/filters.js';
export { mapPaths } from './structural/paths.js';
export type { PathMap, PathSite } from './structural/paths.js';
export { mergeProjections, narrowProjection, removeFromProjection } from './structural/projections.js';
export { moveEntry, removeEntries, setEntry } from './structural/updates.js';
export type { EntryMatch } from './structural/updates.js';
export { UNSAFE_KEYS } from './unsafe-keys.js';
export type * from './update/nodes.js';
export { storedValues, writes } from './update/queries.js';
export type { StoredValue, UpdateWrite } from './update/queries.js';
export { valuesAt } from './values-at.js';
export type { ValueAt } from './values-at.js';

/** The tree of every grammar. */
export type ClauseTree = ArrayFilterNode | DocumentTree | ExpressionNode | FilterTree | ProjectionTree | UpdateTree;

/** How a clause is read: by a schema's resolver for its paths (what `mongo-typed/zod` passes), or without one. */
/** How an expression is read: `outerDepth`, how many levels sit above it (see `parseExpression`). */
export interface ExpressionParseOptions extends ParseOptions {
	outerDepth?: number
}

/**
 * How a filter is read: `outerDepth`, how many levels sit above it, as a `$lookup` pipeline's `$match` sits; `defer`,
 * the field clauses left for a later parse by another schema, each kept as a `DeferredNode` (see `FilterDefer`).
 */
export interface FilterParseOptions extends ParseOptions {
	defer?: FilterDefer,
	outerDepth?: number
}

export interface ParseOptions {
	resolve?: SegmentResolver,
	/** Variables an expression may read beside the system ones: what a `$lookup`'s `let` binds for its pipeline. */
	variables?: readonly string[]
}

/** How a projection is read: a find's, or with `grammar: 'aggregation'` a `$project` stage's. */
export interface ProjectionParseOptions extends ParseOptions {
	grammar?: 'aggregation' | 'find'
}

/**
 * How an update is read: with the `arrayFilters` it is sent with; with `upsert`, the row an update of operators may
 * insert held to a document's depth (`MAX_DEPTH.document`), counting what the update stores. A pipeline's row is left
 * to mongod: a later stage, or a later `$mergeObjects` arm, may drop or replace what an earlier one built, so only
 * running it tells how deep the row is; a pipeline is held to the command's depth alone. What an upsert seeds from its filter
 * isn't counted: `equalityPins(filter, 'mongoSeed')` holds that to the same depth. Nor is where a positional segment (`$`,
 * `$[]`, `$[id]`) leads: mongod refuses one in an upsert's row only when it runs.
 */
export interface UpdateParseOptions extends ParseOptions {
	arrayFilters?: readonly unknown[],
	upsert?: boolean
}

/** `filters` as one that matches what each matches, refusing a fold mongod would refuse; see `andFilters`. */
export function and<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	return kept(andFilters(...filters), ...filters);
}

/**
 * Refuses an operator update whose upserted row would nest past a document's depth, as mongod does: each path it
 * stores at, with the value it stores there (a given value's levels, a computed one's none of its own), and a level
 * more for the list `$push` and `$addToSet` make.
 */
function assertUpsertDepth(update: Extract<UpdateTree, { form: 'operators' }>): void {
	for (const stored of storedValues(update)) {
		// An upsert inserts no source for $rename to move.
		if (stored.kind === 'moved') continue;

		const levels = stored.kind === 'given' ? valueDepth(stored.value) : 0;

		assertRowLevels(stored.path, stored.op === '$push' || stored.op === '$addToSet' ? levels + 1 : levels);
	}

	// An empty $each stores no element, but its list still sits at the path.
	for (const clause of update.clauses) {
		for (const entry of clause.entries) {
			if ('form' in entry && entry.form === 'each' && entry.each.length === 0) assertRowLevels(entry.path, 0);
		}
	}
}

/** `tree` as the same clause in canonical form: every node rebuilt from its parts, `{ $eq: value }` alone read as `value`. */
export function canonical<TTree extends ClauseTree>(tree: TTree): TTree {
	return kept(canonicalOf(tree), tree);
}

function canonicalOf<TTree extends ClauseTree>(tree: TTree): TTree {
	if ('identifier' in tree) return { filter: canonicalFilter(tree.filter), identifier: tree.identifier } as TTree;

	switch (tree.kind) {
		case 'filter': return canonicalFilter(tree) as TTree;
		case 'item': return canonicalDocument(tree) as TTree;
		case 'projection': return canonicalProjection(tree) as TTree;
		case 'update': return canonicalUpdate(tree) as TTree;
		default: return canonicalExpression(tree as ExpressionNode) as TTree;
	}
}

/** Whether `value` is an array filter a parse made: one of `parseArrayFilters`', or one a parsed update holds. */
export function isArrayFilterNode(value: unknown): value is ArrayFilterNode {
	return isBranded(value) && 'identifier' in value;
}

/**
 * Whether `value` is a tree this major of mongo-typed made: a parse's, or a transform's of one. Its root carries a
 * non-enumerable `Symbol.for('mongo-typed.tree')` holding the major version, `2`, which two copies of the library
 * read alike; a tree built by hand, or spread from a parsed one, carries none.
 */
export function isClauseTree(value: unknown): value is ClauseTree {
	return isBranded(value);
}

/** Whether `value` is a document tree a parse made (see {@link isClauseTree}). */
export function isDocumentTree(value: unknown): value is DocumentTree {
	return isBranded(value) && kindOf(value) === 'item';
}

/** Whether `value` is an expression a parse made: `parseExpression`'s root (see {@link isClauseTree}). */
export function isExpressionTree(value: unknown): value is ExpressionNode {
	return isBranded(value) && !('identifier' in value) && !treeKinds.has(kindOf(value));
}

/** Whether `value` is a filter tree a parse or transform made (see {@link isClauseTree}). */
export function isFilterTree(value: unknown): value is FilterTree {
	return isBranded(value) && !('identifier' in value) && kindOf(value) === 'filter';
}

/** Whether `value` is a projection tree a parse or transform made (see {@link isClauseTree}). */
export function isProjectionTree(value: unknown): value is ProjectionTree {
	return isBranded(value) && kindOf(value) === 'projection';
}

/** Whether `value` is an update tree a parse or transform made (see {@link isClauseTree}). */
export function isUpdateTree(value: unknown): value is UpdateTree {
	return isBranded(value) && kindOf(value) === 'update';
}

/**
 * `tree` with each value at a path `match` matches replaced by `map`'s result:
 * - a filter's operands: a value given bare, `$eq`, `$ne`, the ranges, each item of `$in`, `$nin` and `$all`, through
 *   `$not` and `$elemMatch`; its `$expr` constants compared with a matched field, with `{ expr: true }`;
 * - an update's stored values (`$set`, `$setOnInsert`, `$max`, `$min`, each `$push`/`$addToSet` element), `$pull`'s and
 *   `$pullAll`'s operands, its array filters', and every constant a pipeline stores (see `storedValues`);
 * - a document's values.
 * A stored value is offered whole where its path matches, otherwise what lies below it is. A value mapped into an
 * expression goes back as a constant, in `$literal` where it would read as an expression. The same tree comes back
 * when no value changes; a value that would read as operators is refused. A matcher acts by `exact` or `within` only
 * (`assertTransformMatch`); one by `covers` or `overlaps` is refused. A plain function passed as `match` is taken as it
 * is: nothing checks what relation it matches by.
 *
 * A transform visits every path a value reaches, so a node a value holds many times over (server code may share one)
 * is visited, and mapped, once per place it sits: the work multiplies with the sharing. Shared values are read, not
 * refused; an in-process caller sharing values widely should deep-copy them first.
 */
export function mapValues<TTree extends DocumentTree | FilterTree | UpdateTree>(tree: TTree, match: PathMatch, map: (site: ValueSite) => unknown, options: FilterValueOptions = {}): TTree {
	assertTransformMatch(match);

	switch (tree.kind) {
		case 'filter': return kept(mapFilterTree(tree, match, map, options), tree) as TTree;
		case 'item': return kept(mapDocumentTree(tree, match, map), tree) as TTree;
		case 'update': return kept(mapUpdateTree(tree, match, map), tree) as TTree;
	}
}

/** {@link mapValues} with a mapper that may be asynchronous; it runs once per site, in order, shared references multiplying the sites as there. */
export async function mapValuesAsync<TTree extends DocumentTree | FilterTree | UpdateTree>(tree: TTree, match: PathMatch, map: (site: ValueSite) => Promise<unknown> | unknown, options: FilterValueOptions = {}): Promise<TTree> {
	const sites: ValueSite[] = [];

	mapValues(tree, match, (site) => {
		sites.push(site);
		return site.value;
	}, options);

	const results: unknown[] = [];

	for (const site of sites) results.push(await map(site));

	let next = 0;

	return mapValues(tree, match, () => results[next++], options);
}

/** `filters` as one that matches what any matches, refusing a fold mongod would refuse or might; see `orFilters`. */
export function or<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	return kept(orFilters(...filters), ...filters);
}
/**
 * `raw` read as an update's `arrayFilters` on their own, with every refusal that needs no statement: a list of
 * objects without holes (`null` passed over, as mongod does), each nesting within an array filter's depth, each with one
 * valid identifier no other has, and each filter of the array-filter grammar (no `$expr`, `$where`, `$text`,
 * `$jsonSchema` or `$near`). The refusals that need the
 * statement, an identifier no filter defines (`MissingArrayFilter`) or a filter no path uses (`UnusedArrayFilter`),
 * are `parseUpdate`'s; so is reading an identifier's fields by a schema, which only the statement's paths place, so
 * they are read here as without one.
 */
export function parseArrayFilters(raw: unknown): ArrayFilterEntry[] {
	if (!Array.isArray(raw)) throw new ClauseError('InvalidClause', 'arrayFilters', `arrayFilters must be a list, got ${bsonType(raw)}`);

	assertDense(raw, 'arrayFilters');
	for (const [index, filter] of raw.entries()) assertDepth(filter, `arrayFilters.${index}`, 'arrayFilter');

	return readArrayFilters(raw).map(entry => ('kind' in entry ? entry : branded(entry)));
}
/** `raw` read as a document to insert: the fourth grammar, every value at its path. */
export function parseDocument<TSchema extends object = any>(raw: unknown, options: ParseOptions = {}): DocumentTree<TSchema> {
	return branded(parseDocumentTree(raw, options) as DocumentTree<TSchema>);
}
/**
 * `raw` read as an aggregation expression. Alone, a parse can't know what it sits in: it counts it one level down, below
 * the field it computes, as in `$project` or `$set`. `outerDepth` says how many levels sit above it, where it is
 * deeper (inside a document, a `$lookup` pipeline), so the depth mongod refuses at is the one the parse refuses at.
 */
export function parseExpression(raw: unknown, options: ExpressionParseOptions = {}): ExpressionNode {
	assertDepth(raw, '', 'expression', options.outerDepth);

	return branded(parseExpressionNode(raw, { at: '', resolve: options.resolve, variables: variablesInScope(options.variables) }));
}
/** `raw` read as a filter; `TSchema` types {@link serialize}'s result. */
export function parseFilter<TSchema extends object = any>(raw: ObjFilter<TSchema> | unknown, options: FilterParseOptions = {}): FilterTree<TSchema> {
	const scope: FilterScope = { at: '', defer: options.defer, grammar: 'filter', prefix: [], resolve: options.resolve, variables: variablesInScope(options.variables) };

	// A deferred value's depth is the later parse's to judge.
	assertDepth(withoutDeferred(raw, scope), '', 'filter', options.outerDepth);

	const tree = parseFilterTree(raw, scope) as FilterTree<TSchema>;

	assertQueryPlan(tree);

	return branded(tree);
}
/** `raw` read as a find's projection, or with `grammar: 'aggregation'` as a `$project` stage's. */
export function parseProjection(raw: unknown, options: ProjectionParseOptions = {}): ProjectionTree {
	assertDepth(raw, '', 'projection');

	return branded(parseProjectionTree(raw, options));
}
/** `raw` read as an update, operators or a pipeline, with the `arrayFilters` it is sent with. */
export function parseUpdate<TSchema extends object = any>(raw: unknown | Update<TSchema>, options: UpdateParseOptions = {}): UpdateTree<TSchema> {
	assertDepth(raw, '', 'update');
	assertDense(options.arrayFilters ?? [], 'arrayFilters');
	for (const [index, filter] of (options.arrayFilters ?? []).entries()) assertDepth(filter, `arrayFilters.${index}`, 'arrayFilter');

	if (Array.isArray(raw)) return branded(parsePipelineUpdate(raw, options) as UpdateTree<TSchema>);
	if (!isPlainObject(raw)) throw new ClauseError('InvalidClause', '', `An update must be an object of operators or a pipeline, got ${bsonType(raw)}`);

	const tree = parseOperatorUpdate(raw, options);

	if (options.upsert) assertUpsertDepth(tree);

	return branded(tree as UpdateTree<TSchema>);
}
/** `tree` as the clause it stands for: exactly as given where untouched, built from its parts where a transform changed it. */
export function serialize<TSchema extends object>(tree: FilterTree<TSchema>): ObjFilter<TSchema>;
export function serialize<TSchema extends object>(tree: UpdateTree<TSchema>): readonly object[] | Update<TSchema>;
export function serialize<TSchema extends object>(tree: DocumentTree<TSchema>): TSchema;
export function serialize(tree: ArrayFilterNode | ProjectionTree): Record<string, unknown>;
export function serialize(tree: ExpressionNode): unknown;
export function serialize(tree: ClauseTree): unknown;
export function serialize(tree: ClauseTree): unknown {
	if ('identifier' in tree) return sourceOf(tree) ?? serializeFilter(tree.filter);

	switch (tree.kind) {
		case 'filter': return serializeFilter(tree);
		case 'item': return serializeDocument(tree);
		case 'projection': return serializeProjection(tree);
		case 'update': return serializeUpdate(tree);
		default: return serializeExpression(tree as ExpressionNode);
	}
}

/**
 * An update's `arrayFilters` written back as a list, each entry as given where untouched: a filter by `serialize`, a
 * skipped `null` or `undefined` as it was, in its place.
 */
export function serializeArrayFilters(entries: readonly ArrayFilterEntry[]): unknown[] {
	return entries.map(entry => ('kind' in entry ? entry.value : serialize(entry)));
}

const treeKinds = new Set<unknown>(['filter', 'item', 'projection', 'update']);

/** `raw` read as a filter: {@link parseFilter}, named as a builder beside the transforms. */
export function filterOf<TSchema extends object = any>(raw: ObjFilter<TSchema> | unknown, options: FilterParseOptions = {}): FilterTree<TSchema> {
	return parseFilter(raw, options);
}

function kindOf(value: object): unknown {
	return (value as { kind?: unknown }).kind;
}

/**
 * A projection keeping each of `paths` (one covering another keeps the outer), `_id` shown; or `raw` read as one
 * ({@link parseProjection}). A find's, or with `grammar: 'aggregation'` a `$project` stage's.
 */
export function projectionOf(paths: readonly (FieldPath | string)[] | Record<string, unknown>, options: ProjectionParseOptions = {}): ProjectionTree {
	return Array.isArray(paths) ? projectionOfPaths(paths as readonly (FieldPath | string)[], options) : parseProjection(paths, options);
}

/** `raw` read as an update: {@link parseUpdate}, named as a builder beside the transforms. */
export function updateOf<TSchema extends object = any>(raw: unknown | Update<TSchema>, options: UpdateParseOptions = {}): UpdateTree<TSchema> {
	return parseUpdate(raw, options);
}

/**
 * `tree` without an operator's clauses, or those a predicate claims:
 * - a filter's top-level operator (`$comment`, `$text`, `$where`, `$jsonSchema`, `$sampleRate`, `$expr`), through
 *   logical arms and element filters, an arm left empty as `replaceClauses` leaves one; a predicate is given each clause;
 * - an update's operator (`$set`, `$unset`, …), or a pipeline's stage (`$set`, `$unset`, …); a predicate is given the
 *   name. An array filter no path names any longer is dropped (mongod refuses an unused one).
 */
export function withoutOperator<TFilter extends FilterTree>(tree: TFilter, op: ((clause: FilterClause) => boolean) | string): TFilter;
export function withoutOperator<TUpdate extends UpdateTree>(tree: TUpdate, op: ((op: string) => boolean) | string): TUpdate;
export function withoutOperator(tree: FilterTree | UpdateTree, op: ((value: never) => boolean) | string): FilterTree | UpdateTree {
	return tree.kind === 'filter'
		? withoutFilterOperator(tree, op as (clause: FilterClause) => boolean)
		: withoutUpdateOperator(tree, op as (op: string) => boolean);
}
