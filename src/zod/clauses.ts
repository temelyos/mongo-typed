import type { z } from 'zod';

import type { DocumentTree } from '../clauses/document/nodes.js';
import type { ExpressionNode } from '../clauses/expression/nodes.js';
import type { FilterTree } from '../clauses/filter/nodes.js';
import type { DocumentParseOptions, ExpressionParseOptions, FilterParseOptions, ProjectionParseOptions, UpdateParseOptions } from '../clauses/index.js';
import type { PathSpace, PathSpaceEntry } from '../clauses/path-space.js';
import type { ProjectionTree } from '../clauses/projection/nodes.js';
import type { ArrayFilterEntry, UpdateTree } from '../clauses/update/nodes.js';

import { parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate } from '../clauses/index.js';
import { PathMatcher, pathMatcher, PathMatcherOptions } from '../clauses/matcher.js';
import { FieldPath, parsePath } from '../clauses/path.js';
import { assertList } from '../clauses/shared/walk.js';
import { schemaResolver, unwrap } from './schema-paths.js';

/** Every grammar read by one model, its paths resolved by the model's schema. */
export interface ModelClauses<TModel extends z.ZodType<object>> {
	/** The field a path names, record keys kept, positions and indexes left out: the one normaliser of a path. */
	fieldOf(path: FieldPath | string): string,
	/** `parseArrayFilters`, by the model: an identifier's fields read without the schema, as no statement places them. */
	parseArrayFilters(raw: unknown): ArrayFilterEntry[],
	parseDocument(raw: unknown, options?: Omit<DocumentParseOptions, 'resolve'>): DocumentTree<z.output<TModel>>,
	parseExpression(raw: unknown, options?: Omit<ExpressionParseOptions, 'resolve'>): ExpressionNode,
	parseFilter(raw: unknown, options?: Omit<FilterParseOptions, 'resolve'>): FilterTree<z.output<TModel>>,
	parseProjection(raw: unknown, options?: Omit<ProjectionParseOptions, 'resolve'>): ProjectionTree,
	parseUpdate(raw: unknown, options?: Omit<UpdateParseOptions, 'resolve'>): UpdateTree<z.output<TModel>>,
	/** A matcher for `paths`, each string read by the model, so a record key in digits stays a key. */
	pathMatcher(paths: readonly (FieldPath | string)[], options?: PathMatcherOptions): PathMatcher
}

const cache = new WeakMap<z.ZodType, ModelClauses<any>>();

/**
 * The parsers of every grammar for `model`, a zod schema of the documents the clauses run against: each path is read by the
 * schema, so digits are told apart as an array index or a record key, and a path says whether the model declares it.
 */
export function modelClauses<TModel extends z.ZodType<object>>(model: TModel): ModelClauses<TModel> {
	const cached = cache.get(model) as ModelClauses<TModel> | undefined;

	if (cached) return cached;

	const resolve = schemaResolver(model);
	const read = (path: FieldPath | string) => (typeof path === 'string' ? parsePath(path, 'update', { resolve }) : path);
	const clauses: ModelClauses<TModel> = {
		fieldOf: path => read(path).field,
		parseArrayFilters: raw => parseArrayFilters(raw),
		parseDocument: (raw, options) => parseDocument(raw, { ...options, resolve }),
		parseExpression: (raw, options) => parseExpression(raw, { ...options, resolve }),
		parseFilter: (raw, options) => parseFilter(raw, { ...options, resolve }),
		parseProjection: (raw, options) => parseProjection(raw, { ...options, resolve }),
		parseUpdate: (raw, options) => parseUpdate(raw, { ...options, resolve }),
		pathMatcher: (paths, options) => {
			assertList(paths, { caller: 'pathMatcher', name: 'paths' });
			return pathMatcher(paths.map(read), options);
		}
	};

	cache.set(model, clauses);

	return clauses;
}

/**
 * The paths `model` declares, up to `depth` fields deep, each with what it holds, for the arbitraries of
 * `mongo-typed/testing` to draw from. A list's element fields sit at the list's path; a record's keys are left to draw.
 * A schema of itself is followed field by field to `depth`; within one field, met again, it stops.
 */
export function pathSpace(model: z.ZodType, depth = 4): PathSpace {
	const found: PathSpaceEntry[] = [];
	const seen = new Set<string>();
	const walk = (schema: z.ZodType, path: string, level: number, below: ReadonlySet<z.ZodType>): void => {
		const unwrapped = unwrap(schema);

		if (below.has(unwrapped) || level > depth) return;

		const inner = new Set(below).add(unwrapped);
		const def = unwrapped.def as z.core.$ZodTypeDef & Record<string, any>;
		const add = (kind: PathSpaceEntry['kind']) => {
			if (path !== '' && !seen.has(`${kind}:${path}`)) {
				seen.add(`${kind}:${path}`);
				found.push({ kind, path });
			}
		};

		switch (def.type) {
			case 'array':
				add('array');
				walk(def.element as z.ZodType, path, level, inner);
				break;
			case 'intersection':
				walk(def.left as z.ZodType, path, level, inner);
				walk(def.right as z.ZodType, path, level, inner);
				break;
			case 'object':
				add('object');
				for (const [key, child] of Object.entries(def.shape as Record<string, z.ZodType>)) walk(child, path ? `${path}.${key}` : key, level + 1, new Set());
				break;
			case 'pipe':
				if ('reverseTransform' in def) add('field');
				else walk(def.in as z.ZodType, path, level, inner);
				break;
			case 'record':
				add('record');
				break;
			case 'union':
				for (const option of def.options as z.ZodType[]) walk(option, path, level, inner);
				break;
			default:
				add('field');
		}
	};

	walk(model, '', 0, new Set());

	return found;
}
