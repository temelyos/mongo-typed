import type { z } from 'zod';

import type { DocumentTree } from '../clauses/document/document.js';
import type { ExpressionNode } from '../clauses/expression/nodes.js';
import type { FilterTree } from '../clauses/filter/nodes.js';
import type { ProjectionTree } from '../clauses/projection/nodes.js';
import type { UpdateTree } from '../clauses/update/nodes.js';

import { parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate } from '../clauses/index.js';
import { FieldPath, parsePath } from '../clauses/path.js';
import { schemaResolver } from './schema-paths.js';

/** Every grammar read by one model, its paths resolved by the model's schema. */
export interface ModelClauses<TModel extends z.ZodType<object>> {
	/** The field a path names, record keys kept, positions and indexes left out: the one normaliser of a path. */
	fieldOf(path: FieldPath | string): string,
	parseDocument(raw: unknown): DocumentTree<z.output<TModel>>,
	parseExpression(raw: unknown): ExpressionNode,
	parseFilter(raw: unknown): FilterTree<z.output<TModel>>,
	parseProjection(raw: unknown, options?: { grammar?: 'aggregation' | 'find' }): ProjectionTree,
	parseUpdate(raw: unknown, options?: { arrayFilters?: readonly unknown[] }): UpdateTree<z.output<TModel>>
}

const cache = new WeakMap<z.ZodType, ModelClauses<any>>();

/**
 * The parsers of every grammar for `model`, the repository's find or stored schema: each path is read by the
 * schema, so digits are told apart as an array index or a record key, and a path says whether the model declares it.
 */
export function modelClauses<TModel extends z.ZodType<object>>(model: TModel): ModelClauses<TModel> {
	const cached = cache.get(model) as ModelClauses<TModel> | undefined;

	if (cached) return cached;

	const resolve = schemaResolver(model);
	const clauses: ModelClauses<TModel> = {
		fieldOf: path => (typeof path === 'string' ? parsePath(path, 'update', { resolve }) : path).field,
		parseDocument: raw => parseDocument(raw),
		parseExpression: raw => parseExpression(raw, { resolve }),
		parseFilter: raw => parseFilter(raw, { resolve }),
		parseProjection: (raw, options) => parseProjection(raw, { ...options, resolve }),
		parseUpdate: (raw, options) => parseUpdate(raw, { ...options, resolve })
	};

	cache.set(model, clauses);

	return clauses;
}
