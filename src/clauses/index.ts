import type { ObjFilter } from '../filter.js';
import type { Update } from '../update.js';
import type { ExpressionNode } from './expression/nodes.js';
import type { FilterTree } from './filter/nodes.js';
import type { ProjectionTree } from './projection/nodes.js';
import type { ValueSite } from './sites.js';
import type { ArrayFilterNode, UpdateTree } from './update/nodes.js';

import { canonicalDocument, canonicalExpression, canonicalProjection, canonicalUpdate } from './canonical.js';
import { DocumentTree, mapDocumentTree, parseDocumentTree, serializeDocument } from './document/document.js';
import { parseExpression as parseExpressionNode } from './expression/parse.js';
import { serializeExpression } from './expression/serialize.js';
import { parseFilterTree } from './filter/parse.js';
import { serializeFilter } from './filter/serialize.js';
import { andFilters, canonicalFilter, FilterValueOptions, mapFilterTree, orFilters } from './filter/transforms.js';
import { PathMatch } from './matcher.js';
import { SegmentResolver } from './path.js';
import { parseProjectionTree } from './projection/parse.js';
import { serializeProjection } from './projection/serialize.js';
import { parseUpdateTree } from './update/parse.js';
import { serializeUpdate } from './update/serialize.js';
import { mapUpdateTree } from './update/transforms.js';

export type { Context, LogicalStep } from './context.js';
export { documentValues } from './document/document.js';
export type { DocumentNode, DocumentTree, DocumentValue } from './document/document.js';
export { CLAUSE_ERROR_CODES, ClauseError, isClauseError } from './errors.js';
export type { ClauseErrorCode } from './errors.js';
export type * from './expression/nodes.js';
export { hasNoStoredPaths, reads } from './expression/reads.js';
export type { ExpressionReads } from './expression/reads.js';
export type * from './filter/nodes.js';
export { comparisons, equalityPins, fieldConditions, filterReads, opaqueNodes, pinnedId } from './filter/queries.js';
export type { Comparison, EqualityMode, EqualityPin, FieldCondition, FilterReads } from './filter/queries.js';
export type { FilterValueOptions } from './filter/transforms.js';
export { pathMatcher } from './matcher.js';
export type { PathMatch, PathMatcher } from './matcher.js';
export { EXPR_OPERATORS } from './operators/expression.js';
export type { ArgKind, ExprCategory, ExprOperatorName, ExprOperatorSpec } from './operators/expression.js';
export { FILTER_OPERATORS } from './operators/filter.js';
export type { FilterOperatorName, FilterOperatorSpec } from './operators/filter.js';
export { META_KEYWORDS, PROJECTION_OPERATORS } from './operators/projection.js';
export type { MetaKeyword, ProjectionOperatorName } from './operators/projection.js';
export { STAGES, UPDATE_STAGES } from './operators/stage.js';
export type { StageName, StageSpec, UpdateStageName } from './operators/stage.js';
export { PUSH_MODIFIERS, UPDATE_OPERATORS } from './operators/update.js';
export type { UpdateOperatorName, UpdateOperatorSpec } from './operators/update.js';
export { MONGODB_VERSION } from './operators/version.js';
export { fieldReadings, joinFieldPaths, parsePath, path } from './path.js';
export type { FieldPath, PathGrammar, Segment, SegmentReading, SegmentResolver } from './path.js';
export type * from './projection/nodes.js';
export { isSameBson } from './same-value.js';
export type { BsonEquals } from './same-value.js';
export type { ValueSite } from './sites.js';
export { UNSAFE_KEYS } from './unsafe-keys.js';
export type * from './update/nodes.js';
export { arrayFilterIdentifiers } from './update/parse.js';
export { storedValues, writes } from './update/queries.js';
export type { StoredValue, UpdateWrite } from './update/queries.js';

/** The tree of every grammar. */
export type ClauseTree = ArrayFilterNode | DocumentTree | ExpressionNode | FilterTree | ProjectionTree | UpdateTree;

/** How a clause is read: by a schema's resolver for its paths (what `mongo-typed/zod` passes), or without one. */
export interface ParseOptions {
	resolve?: SegmentResolver
}

/** What a transform of values returns at a site: the value to keep there. */
export type ValueMapper = (site: ValueSite) => unknown;

/** `filters` as one that matches what each matches; see {@link andFilters}. */
export function and<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	return andFilters(...filters);
}

/** `tree` as the same clause in canonical form: every node rebuilt from its parts, `{ $eq: value }` alone read as `value`. */
export function canonical<TTree extends ClauseTree>(tree: TTree): TTree {
	if ('identifier' in tree) return { filter: canonicalFilter(tree.filter), identifier: tree.identifier } as TTree;

	switch (tree.kind) {
		case 'filter': return canonicalFilter(tree) as TTree;
		case 'item': return canonicalDocument(tree) as TTree;
		case 'projection': return canonicalProjection(tree) as TTree;
		case 'update': return canonicalUpdate(tree) as TTree;
		default: return canonicalExpression(tree as ExpressionNode) as TTree;
	}
}

/**
 * `tree` with each value at a path `match` matches replaced by `map`'s result: a filter's operands (a value given bare,
 * `$eq`, `$ne`, the ranges, each item of `$in`, `$nin` and `$all`, through `$not` and `$elemMatch`); an update's stored
 * values (`$set`, `$setOnInsert`, `$max`, `$min`, each `$push`/`$addToSet` element, a pipeline's constants), `$pull`'s
 * and `$pullAll`'s operands, and its array filters'; a document's values. A stored value is offered whole where its
 * path matches, otherwise what lies below it is. A filter's `$expr` literals are offered with `{ expr: true }`.
 * The same tree comes back when no value changes. A value that would read as operators is refused.
 */
export function mapValues<TTree extends DocumentTree | FilterTree | UpdateTree>(tree: TTree, match: PathMatch, map: ValueMapper, options: FilterValueOptions = {}): TTree {
	switch (tree.kind) {
		case 'filter': return mapFilterTree(tree, match, map, options) as TTree;
		case 'item': return mapDocumentTree(tree, match, map) as TTree;
		case 'update': return mapUpdateTree(tree, match, map) as TTree;
	}
}

/** {@link mapValues} with a mapper that may be asynchronous; it runs once per site, in order. */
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

/** `filters` as one that matches what any matches; see {@link orFilters}. */
export function or<TSchema>(...filters: readonly FilterTree<TSchema>[]): FilterTree<TSchema> {
	return orFilters(...filters);
}

/** `raw` read as a document to insert: the fourth grammar, every value at its path. */
export function parseDocument<TSchema extends object = any>(raw: unknown): DocumentTree<TSchema> {
	return parseDocumentTree(raw) as DocumentTree<TSchema>;
}

/** `raw` read as an aggregation expression. */
export function parseExpression(raw: unknown, options: ParseOptions = {}): ExpressionNode {
	return parseExpressionNode(raw, { at: '', resolve: options.resolve });
}

/** `raw` read as a filter; `TSchema` types {@link serialize}'s result. */
export function parseFilter<TSchema extends object = any>(raw: ObjFilter<TSchema> | unknown, options: ParseOptions = {}): FilterTree<TSchema> {
	return parseFilterTree(raw, { at: '', grammar: 'filter', prefix: [], resolve: options.resolve }) as FilterTree<TSchema>;
}

/** `raw` read as a find's projection, or with `grammar: 'aggregation'` as a `$project` stage's. */
export function parseProjection(raw: unknown, options: ParseOptions & { grammar?: 'aggregation' | 'find' } = {}): ProjectionTree {
	return parseProjectionTree(raw, options);
}

/** `raw` read as an update, operators or a pipeline, with the `arrayFilters` it is sent with. */
export function parseUpdate<TSchema extends object = any>(raw: unknown | Update<TSchema>, options: ParseOptions & { arrayFilters?: readonly unknown[] } = {}): UpdateTree<TSchema> {
	return parseUpdateTree(raw, options) as UpdateTree<TSchema>;
}

/** `tree` as the clause it stands for: exactly as given where untouched, built from its parts where a transform changed it. */
export function serialize<TSchema extends object>(tree: FilterTree<TSchema>): ObjFilter<TSchema>;
export function serialize<TSchema extends object>(tree: UpdateTree<TSchema>): readonly object[] | Update<TSchema>;
export function serialize<TSchema extends object>(tree: DocumentTree<TSchema>): TSchema;
export function serialize(tree: ArrayFilterNode | ProjectionTree): Record<string, unknown>;
export function serialize(tree: ExpressionNode): unknown;
export function serialize(tree: ClauseTree): unknown;
export function serialize(tree: ClauseTree): unknown {
	if ('identifier' in tree) return tree.raw ?? serializeFilter(tree.filter);

	switch (tree.kind) {
		case 'filter': return serializeFilter(tree);
		case 'item': return serializeDocument(tree);
		case 'projection': return serializeProjection(tree);
		case 'update': return serializeUpdate(tree);
		default: return serializeExpression(tree as ExpressionNode);
	}
}
