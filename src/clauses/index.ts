import type { ObjFilter } from '../filter.js';
import type { Update } from '../update.js';
import type { DocumentTree } from './document/nodes.js';
import type { ExpressionNode } from './expression/nodes.js';
import type { FilterTree } from './filter/nodes.js';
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
import { FilterDefer, parseFilterTree } from './filter/parse.js';
import { assertQueryPlan } from './filter/plan.js';
import { serializeFilter } from './filter/serialize.js';
import { mapFilterTree } from './filter/transforms.js';
import { assertTransformMatch, PathMatch } from './matcher.js';
import { FieldPath, SegmentResolver } from './path.js';
import { parseProjectionTree } from './projection/parse.js';
import { serializeProjection } from './projection/serialize.js';
import { asCaller, assertTree, described, finished, grammarOf, isSkippedEntry, kept } from './shared/brand.js';
import { bsonType, isPlainObject, kindOf } from './shared/objects.js';
import { optionsOf, sourceOf, TreeOptions } from './shared/raw.js';
import { assertList, copyChecked, copyOut, optionalList, UndefinedKeys } from './shared/walk.js';
import { holdsDeferred as clauseHoldsDeferred, withoutFilterOperator } from './structural/filters.js';
import { projectionOfPaths } from './structural/projections.js';
import { removeDocumentValues, RemoveTest, removeUpdateValues } from './structural/remove-values.js';
import { withoutUpdateOperator } from './structural/updates.js';
import { parseOperatorUpdate, readArrayFilters } from './update/operators.js';
import { parsePipelineUpdate } from './update/pipeline.js';
import { serializeUpdate } from './update/serialize.js';
import { FlattenTest, UpdateUndefinedKeys } from './update/shaping.js';
import { mapUpdateTree } from './update/transforms.js';
import { assertUpsertDepth } from './update/upsert.js';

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

export { clauseReads, comparisons, conditionLeaves, fieldConditions, filterClauses, filterReads, opaqueNodes } from './filter/queries.js';
export type { ClauseAt, Comparison, ConditionClass, ConditionLeaf, FieldCondition, FilterReads } from './filter/queries.js';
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
export { projectionReads } from './projection/queries.js';
export type { ProjectionRead } from './projection/queries.js';
export type { BsonEquals } from './same-value.js';
export { MAX_DEPTH } from './shared/walk.js';
export type { ValueSite } from './sites.js';
export { deferredParts, flatten, replaceClauses, split } from './structural/filters.js';
export type { AndedFilters, ClauseSite, DeferredPart, DeferredPartsOptions, FieldClause, FilterSplit, SplitOptions } from './structural/filters.js';
export { mapPaths } from './structural/paths/index.js';
export type { MapPathsOptions, PathRename } from './structural/paths/index.js';
export { mergeProjections, narrowProjection, removeFromProjection } from './structural/projections.js';
export type { RemoveTest } from './structural/remove-values.js';
export { moveEntry, removeEntries, setEntry } from './structural/updates.js';
export type { EntryTest, NewEntry } from './structural/updates.js';
export { UNSAFE_KEYS } from './unsafe-keys.js';
export type * from './update/nodes.js';
export { storedValues, writes } from './update/queries.js';
export type { StoredExpression, StoredGiven, StoredMove, StoredValue, UpdateWrite } from './update/queries.js';
export type { FlattenTest } from './update/shaping.js';

export { valuesAt } from './values-at.js';
export type { ValueAt } from './values-at.js';

/** The tree of every grammar. */
export type ClauseTree = ArrayFilterNode | DocumentTree | ExpressionNode | FilterTree | ProjectionTree | UpdateTree;

/**
 * How a document to insert is read: with `ignoreUndefined`, a key holding `undefined` at any depth is left out, a
 * `Map`'s too, as the driver's `ignoreUndefined` writes it; a list keeps its elements. The tree keeps it: a field
 * `mapValues` maps to `undefined` is left out, but the row's `_id`, which is refused.
 */
export interface DocumentParseOptions extends ParseOptions {
	ignoreUndefined?: boolean
}

/** How a clause is read: by a schema's resolver for its paths (what `mongo-typed/clauses/zod` passes), or without one. */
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
	/**
	 * Which objects `$set` and `$setOnInsert` write are read as the fields they hold, in the object's place and order,
	 * recursively: `{ $set: { name: { first: 'a' } } }` taken at `name` reads as `{ $set: { 'name.first': 'a' } }`,
	 * merged into the row's `name` rather than written over it. Asked of each entry, and each object below one it took,
	 * whose value is a plain object (not a list, a DBRef or a BSON value), before the paths are checked against one
	 * another, so `{ name: { first: 'a' }, 'name.last': 'b' }` reads as two paths that don't conflict. `{}` taken reads
	 * as no entry. An object holding a key no path can name (empty, `$`-prefixed, dotted, `__proto__`, `constructor`,
	 * `prototype`), or digits a path would read as a list's position rather than a record's key or a declared field (by
	 * the schema, where there is one), is refused where it is taken (`TransformRefused`). An update of operators only;
	 * the tree doesn't keep it: an entry a transform adds is written as given.
	 */
	flatten?: FlattenTest,
	/**
	 * Read a key holding `undefined` as absent, as the driver's `ignoreUndefined` writes the statement: a clause, an
	 * entry of any operator, and a key at any depth of what an entry holds, but in a condition (`$pull`'s and
	 * `$pullAll`'s), where leaving a key out would widen what it matches, and in the array filters. A `Map`'s keys too, as
	 * the driver writes a `Map` as a document. A list keeps its elements, `undefined` ones too (BSON writes them as
	 * `null`). Read as the statement is copied, a node shared once. `{ $set: { a: undefined } }` reads as
	 * `{ $set: {} }`. The tree keeps it: what `setEntry` adds and `mapValues` returns is read the same way. An update of
	 * operators only: a pipeline's stages are read as given.
	 */
	ignoreUndefined?: boolean,
	upsert?: boolean
}

/** `filters` as one that matches what each matches, refusing a fold mongod would refuse; see `andFilters`. */
export function and<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	for (const filter of filters) assertTree('and', filter, 'filter');

	return kept(andFilters(...filters), ...filters);
}

/** `tree` as the same clause in canonical form: every node rebuilt from its parts, `{ $eq: value }` alone read as `value`. */
export function canonical<TTree extends ClauseTree>(tree: TTree): TTree {
	assertTree('canonical', tree);

	return kept(canonicalOf(tree), tree);
}

function canonicalOf<TTree extends ClauseTree>(tree: TTree): TTree {
	const grammar = grammarOf(tree);

	switch (grammar) {
		case 'array filter': {
			const { filter, identifier } = tree as ArrayFilterNode;

			return { filter: canonicalFilter(filter), identifier } as TTree;
		}
		case 'document': return canonicalDocument(tree as DocumentTree) as TTree;
		case 'expression': return canonicalExpression(tree as ExpressionNode) as TTree;
		case 'filter': return canonicalFilter(tree as FilterTree) as TTree;
		case 'projection': return canonicalProjection(tree as ProjectionTree) as TTree;
		case 'update': return canonicalUpdate(tree as UpdateTree) as TTree;
		default: return unread('canonical', tree);
	}
}

/** Whether `filter` holds a deferred clause, at any position. */
function holdsDeferred(filter: FilterTree): boolean {
	return filter.clauses.some(clause => clauseHoldsDeferred(clause));
}

/** Whether `value` is an array filter a parse made: one of `parseArrayFilters`', or one a parsed update holds. */
export function isArrayFilterNode(value: unknown): value is ArrayFilterNode {
	return grammarOf(value) === 'array filter';
}

/**
 * Whether `value` is a tree this major of mongo-typed made: a parse's, or a transform's of one. Its root carries a
 * non-enumerable `Symbol.for('mongo-typed.tree')` holding the major version, `3`, which two copies of the library
 * read alike; a tree built by hand, or spread from a parsed one, carries none.
 */
export function isClauseTree(value: unknown): value is ClauseTree {
	return grammarOf(value) !== undefined;
}

/** Whether `value` is a document tree a parse made (see {@link isClauseTree}). */
export function isDocumentTree(value: unknown): value is DocumentTree {
	return grammarOf(value) === 'document';
}

/** Whether `value` is an expression a parse made: `parseExpression`'s root (see {@link isClauseTree}). */
export function isExpressionTree(value: unknown): value is ExpressionNode {
	return grammarOf(value) === 'expression';
}

/** Whether `value` is a filter tree a parse or transform made (see {@link isClauseTree}). */
export function isFilterTree(value: unknown): value is FilterTree {
	return grammarOf(value) === 'filter';
}

/** Whether `value` is a projection tree a parse or transform made (see {@link isClauseTree}). */
export function isProjectionTree(value: unknown): value is ProjectionTree {
	return grammarOf(value) === 'projection';
}

/** Whether `value` is an update tree a parse or transform made (see {@link isClauseTree}). */
export function isUpdateTree(value: unknown): value is UpdateTree {
	return grammarOf(value) === 'update';
}

/**
 * `tree` with each value at a path `match` matches replaced by `map`'s result:
 * - a filter's operands: a value given bare, `$eq`, `$ne`, the ranges, each item of `$in`, `$nin` and `$all`, through
 *   `$not` and `$elemMatch`; with `{ expr: true }`, its `$expr` constants compared with a matched field, at any depth,
 *   named arguments too (`$cond`'s `if`, `$switch`'s branches, `$let`'s `vars` and `in`, ...), but not where `$let`,
 *   `$map` or `$filter` rebinds `CURRENT`, nor a constant a variable binds; a list or document of nothing but constants
 *   is offered whole, as its `$literal` would be (`$in`'s list item by item);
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
 *
 * The value `map` is handed is the tree's own, read-only: editing it in place is unsupported: return an edited copy instead (`cloneClause` from `mongo-typed/testing` copies one); what it returns is copied, as a parse copies its input.
 */
export function mapValues<TTree extends DocumentTree | FilterTree | UpdateTree>(tree: TTree, match: PathMatch, map: (site: ValueSite) => unknown, options: FilterValueOptions = {}): TTree {
	assertTree('mapValues', tree, 'document', 'filter', 'update');
	assertTransformMatch(match);

	// What `map` gives is copied, as a parse copies its input, and read as the tree was; the value it is handed is the tree's own, read-only.
	// A pipeline's constants are read as given, as its parse reads them.
	const isReadSo = tree.kind === 'item' || (tree.kind === 'update' && tree.form === 'operators');
	const undefinedKeys: undefined | UndefinedKeys = isReadSo && optionsOf(tree).ignoreUndefined ? { from: 'value' } : undefined;
	const own = (site: ValueSite) => {
		const value = map(site);

		return Object.is(value, site.value) ? value : asCaller('mapValues', () => copyChecked(value, site.path.raw, 'filter', undefined, site.role === 'stored' ? undefinedKeys : undefined));
	};

	switch (tree.kind) {
		case 'filter': return kept(mapFilterTree(tree, match, own, options), tree) as TTree;
		case 'item': return kept(mapDocumentTree(tree, match, own, optionsOf(tree).ignoreUndefined), tree) as TTree;
		case 'update': return kept(mapUpdateTree(tree, match, own, optionsOf(tree).ignoreUndefined), tree) as TTree;
		default: return unread('mapValues', tree);
	}
}

/** {@link mapValues} with a mapper that may be asynchronous; it runs once per site, in order, shared references multiplying the sites as there. */
export async function mapValuesAsync<TTree extends DocumentTree | FilterTree | UpdateTree>(tree: TTree, match: PathMatch, map: (site: ValueSite) => Promise<unknown> | unknown, options: FilterValueOptions = {}): Promise<TTree> {
	assertTree('mapValuesAsync', tree, 'document', 'filter', 'update');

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
	for (const filter of filters) assertTree('or', filter, 'filter');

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
	return asCaller('parseArrayFilters', () => readArrayFilterList(raw));
}

/** `raw` read as a document to insert: the fourth grammar, every value at its path. */
export function parseDocument<TSchema extends object = any>(raw: unknown, options: DocumentParseOptions = {}): DocumentTree<TSchema> {
	const readAs = treeOptions('parseDocument', options);

	return asCaller('parseDocument', () => finished(parseDocumentTree(raw, options) as DocumentTree<TSchema>, readAs));
}
/**
 * `raw` read as an aggregation expression. Alone, a parse can't know what it sits in: it counts it one level down, below
 * the field it computes, as in `$project` or `$set`. `outerDepth` says how many levels sit above it, where it is
 * deeper (inside a document, a `$lookup` pipeline), so the depth mongod refuses at is the one the parse refuses at.
 */
export function parseExpression(raw: unknown, options: ExpressionParseOptions = {}): ExpressionNode {
	const readAs = treeOptions('parseExpression', options);
	const copy = asCaller('parseExpression', () => copyChecked(raw, '', 'expression', options.outerDepth));

	return finished(parseExpressionNode(copy, { at: '', resolve: options.resolve, variables: variablesInScope(options.variables) }), readAs);
}
/** `raw` read as a filter; `TSchema` types {@link serialize}'s result. */
export function parseFilter<TSchema extends object = any>(raw: ObjFilter<TSchema> | unknown, options: FilterParseOptions = {}): FilterTree<TSchema> {
	const spare = options.defer?.spare;

	if (spare !== undefined && typeof spare !== 'function') throw new TypeError(`parseFilter: expected defer.spare to be a function, got ${kindOf(spare)}`);

	const readAs = treeOptions('parseFilter', options);
	const copy = asCaller('parseFilter', () => copyChecked(raw, '', 'filter', options.outerDepth));
	const tree = parseFilterTree(copy, { at: '', defer: options.defer, grammar: 'filter', prefix: [], resolve: options.resolve, variables: variablesInScope(options.variables) }) as FilterTree<TSchema>;

	assertQueryPlan(tree);

	return finished(tree, readAs);
}
/** `raw` read as a find's projection, or with `grammar: 'aggregation'` as a `$project` stage's. */
export function parseProjection(raw: unknown, options: ProjectionParseOptions = {}): ProjectionTree {
	const readAs = treeOptions('parseProjection', options);

	return finished(parseProjectionTree(asCaller('parseProjection', () => copyChecked(raw, '', 'projection')), options), readAs);
}
/** `raw` read as an update, operators or a pipeline, with the `arrayFilters` it is sent with: a list, `null` read as none, as mongod reads it. */
export function parseUpdate<TSchema extends object = any>(raw: unknown | Update<TSchema>, options: UpdateParseOptions = {}): UpdateTree<TSchema> {
	if (options.flatten !== undefined && typeof options.flatten !== 'function') throw new TypeError(`parseUpdate: expected flatten to be a function, got ${kindOf(options.flatten)}`);

	const readAs = treeOptions('parseUpdate', options);
	// A pipeline's stages are read as given: `ignoreUndefined` reads an update of operators.
	const copy = asCaller('parseUpdate', () => copyChecked(raw, '', 'update', undefined, options.ignoreUndefined && !Array.isArray(raw) ? UpdateUndefinedKeys : undefined));

	// The statement's shape, then the array filters (a list, `null` taken as none), then the rest: mongod checks an
	// update's fields in the order the command lists them, and the driver writes `u` before `arrayFilters`.
	if (!Array.isArray(copy) && !isPlainObject(copy)) throw new ClauseError('InvalidClause', '', `An update must be an object of operators or a pipeline, got ${bsonType(copy)}`);

	const given = optionalList(options.arrayFilters, { at: 'arrayFilters' });
	const arrayFilters = asCaller('parseUpdate', () => given?.map((filter, index) => copyChecked(filter, `arrayFilters.${index}`, 'arrayFilter')));
	const read = { ...options, ...(arrayFilters && { arrayFilters }) };

	if (Array.isArray(copy)) return finished(parsePipelineUpdate(copy, read) as UpdateTree<TSchema>, readAs);

	const tree = parseOperatorUpdate(copy as Record<string, unknown>, read);

	if (options.upsert) assertUpsertDepth(tree);

	return finished(tree as UpdateTree<TSchema>, readAs);
}
/**
 * A projection keeping each of `paths` (one covering another keeps the outer), `_id` shown: a find's, or with
 * `grammar: 'aggregation'` a `$project` stage's. `paths` that is no list is a `TypeError`.
 */
export function projectionOf(paths: readonly (FieldPath | string)[], options: ProjectionParseOptions = {}): ProjectionTree {
	assertList(paths, { caller: 'projectionOf', name: 'paths' });

	return projectionOfPaths(paths, options);
}

function readArrayFilterList(raw: unknown): ArrayFilterEntry[] {
	assertList(raw, { at: 'arrayFilters' });

	const copied = raw.map((filter, index) => copyChecked(filter, `arrayFilters.${index}`, 'arrayFilter'));

	return readArrayFilters(copied).map(entry => finished(entry, {}));
}

/**
 * `tree` without the values at a path `match` matches that `test` takes: a key out of its object, an element out of
 * its list, the elements after it moving up. Asked of what lies below an update's entries (what `$set`, `$setOnInsert`,
 * `$max`, `$min`, `$push` and `$addToSet` store, and each item `$each` adds), or of a document's values, its fields
 * among them; never of a condition (`$pull`'s, `$pullAll`'s, an array filter), nor of an entry's own value, which
 * `removeEntries`, `moveEntry` and `setEntry` change. Each value is asked once what it holds has been, without what
 * was taken from it, so one pass leaves nothing `test` would take: a value a removal leaves empty is asked as empty.
 * An element's path holds its index as read. The same tree comes back when nothing goes; an entry left empty stays. An
 * object it changes is written back as a plain one, as `mapValues` writes one; a node a value shares is visited once
 * per place it sits, as there.
 * A matcher acts by `exact` or `within` (`assertTransformMatch`). A pipeline is refused (`TransformRefused`), and so is
 * a filter (a `TypeError`): taking an operand out would change what it matches; and a document's `_id`, which the row
 * keeps (`TransformRefused`).
 *
 * The value `test` is handed is the tree's own, read-only. `test` must return a boolean.
 */
export function removeValues<TTree extends DocumentTree | UpdateTree>(tree: TTree, match: PathMatch, test: RemoveTest): TTree {
	assertTree('removeValues', tree, 'document', 'update');
	assertTransformMatch(match);

	if (typeof test !== 'function') throw new TypeError(`removeValues: expected test to be a function, got ${kindOf(test)}`);

	const removal = { match, test };

	switch (tree.kind) {
		case 'item': return kept(removeDocumentValues(tree, removal), tree) as TTree;
		case 'update': return kept(removeUpdateValues(tree, removal), tree) as TTree;
		default: return unread('removeValues', tree);
	}
}

/**
 * `tree` as the clause it stands for: exactly as given where untouched, built from its parts where a transform changed
 * it. A filter still holding a deferred clause is refused (`TransformRefused`): its value is unread, so it is no clause
 * to send. Split the deferred part off first (`split`, `deferredParts`). Anything but a root a parse or transform made
 * (a plain clause, a tree built by hand, spread or cloned, a sub-tree) is refused with a `TypeError`.
 */
export function serialize<TSchema extends object>(tree: FilterTree<TSchema>): ObjFilter<TSchema>;
export function serialize<TSchema extends object>(tree: UpdateTree<TSchema>): readonly object[] | Update<TSchema>;
export function serialize<TSchema extends object>(tree: DocumentTree<TSchema>): TSchema;
export function serialize(tree: ArrayFilterNode | ProjectionTree): Record<string, unknown>;
export function serialize(tree: ExpressionNode): unknown;
export function serialize(tree: ClauseTree): unknown;
export function serialize(tree: ClauseTree): unknown {
	assertTree('serialize', tree);

	// What is handed out is a copy: no edit of it reaches the tree, or a tree sharing its nodes.
	return copyOut(written(tree));
}

/**
 * An update's `arrayFilters` written back as a list, each entry as given where untouched: a filter by `serialize`, a
 * skipped `null` or `undefined` as it was, in its place. An entry no parse made is refused with a `TypeError`.
 */
export function serializeArrayFilters(entries: readonly ArrayFilterEntry[]): unknown[] {
	if (!Array.isArray(entries)) throw new TypeError(`serializeArrayFilters: expected a list of array filters, got ${described(entries)}`);

	return entries.map((entry: unknown) => {
		if (isSkippedEntry(entry)) return entry.value;

		assertTree('serializeArrayFilters', entry, 'array filter');

		return serialize(entry as ArrayFilterNode);
	});
}

/**
 * How a tree was read, as a transform reads what it adds: the options a parse was given that say how. `variables`
 * that is no list is `caller`'s `TypeError`, before anything in the clause.
 */
function treeOptions(caller: string, options: DocumentParseOptions & FilterParseOptions & UpdateParseOptions): TreeOptions {
	const variables = optionalList(options.variables, { caller, name: 'variables' });

	if (options.ignoreUndefined !== undefined && typeof options.ignoreUndefined !== 'boolean') throw new TypeError(`${caller}: expected ignoreUndefined to be a boolean, got ${kindOf(options.ignoreUndefined)}`);

	return {
		...(options.ignoreUndefined && (caller === 'parseDocument' || caller === 'parseUpdate') && { ignoreUndefined: true }),
		...(options.outerDepth !== undefined && { outerDepth: options.outerDepth }),
		...(options.resolve && { resolve: options.resolve }),
		...(options.upsert && { upsert: true }),
		// The caller's list is copied: the tree's options are its own.
		...(variables && { variables: [...variables] })
	};
}

/** Refuses `tree`, of a kind no case reads: past {@link assertTree}, only a later 3.x's tree could be. */
function unread(caller: string, tree: unknown): never {
	throw new TypeError(`${caller}: expected a parsed tree, got ${described(tree)}`);
}

/**
 * `tree` without the clauses of the operators `op` names:
 * - a filter's top-level operators (`$comment`, `$text`, `$where`, `$jsonSchema`, `$sampleRate`, `$expr`), through
 *   logical arms: an `$and` arm left empty drops out; an `$or` arm left empty would widen the filter to every row, and a
 *   `$nor` arm would match none, so either is refused (`TransformRefused`). An arm left holding only `$and`s and `$or`s
 *   of empty arms is left empty too; an arm it takes nothing from stays as it was, `{}` included. `replaceClauses` drops clauses by a test;
 * - an update's operators (`$set`, `$unset`, …), or a pipeline's stages (`$set`, `$unset`, …). An array filter no
 *   path names any longer is dropped, as mongod refuses an unused one; an update of operators left with none comes
 *   back `undefined`, since `{}` would replace the row: the caller skips the write. A pipeline left empty changes
 *   nothing, and stays.
 * `op` is a name, or any iterable of names (a hole, `null` or `undefined` names none, as in 3.0.0); anything else is a
 * `TypeError`.
 */
export function withoutOperator<TFilter extends FilterTree>(tree: TFilter, op: readonly string[] | string): TFilter;
export function withoutOperator<TUpdate extends UpdateTree>(tree: TUpdate, op: readonly string[] | string): TUpdate | undefined;
export function withoutOperator(tree: FilterTree | UpdateTree, op: readonly string[] | string): FilterTree | undefined | UpdateTree {
	assertTree('withoutOperator', tree, 'filter', 'update');

	const given: unknown = op;

	const isNames = given === null || given === undefined || typeof (given as Partial<Iterable<unknown>>)[Symbol.iterator] === 'function';

	if (!isNames) throw new TypeError(`withoutOperator: expected op to be a name or a list, got ${kindOf(given)}`);

	const ops: ReadonlySet<string> = new Set(typeof op === 'string' ? [op] : op);

	return tree.kind === 'filter' ? withoutFilterOperator(tree, ops) : withoutUpdateOperator(tree, ops);
}

function written(tree: ClauseTree): unknown {
	const grammar = grammarOf(tree);

	switch (grammar) {
		case 'array filter': return sourceOf(tree) ?? serializeFilter((tree as ArrayFilterNode).filter);
		case 'document': return serializeDocument(tree as DocumentTree);
		case 'expression': return serializeExpression(tree as ExpressionNode);
		case 'filter': {
			if (holdsDeferred(tree as FilterTree)) throw new ClauseError('TransformRefused', '', 'The filter holds a deferred clause, unread: split it off before sending the filter');
			return serializeFilter(tree as FilterTree);
		}
		case 'projection': return serializeProjection(tree as ProjectionTree);
		case 'update': return serializeUpdate(tree as UpdateTree);
		default: return unread('serialize', tree);
	}
}
