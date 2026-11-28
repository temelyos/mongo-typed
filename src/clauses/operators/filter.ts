/**
 * The query operators of MongoDB 8.0 (https://www.mongodb.com/docs/v8.0/reference/operator/query/), by where they sit
 * and the operand mongod 8.0.17 takes:
 * - `place`: `top` is a key of a filter beside its fields (`$and`, `$expr`, `$text`); `field` a key of a field's
 *   condition; `geometry` a key inside a geospatial operand, kept as part of it;
 * - `operand`: the rule the parser checks the operand by (see `filter/operands.ts`);
 * - `isTopLevelOnly`: refused inside `$elemMatch`; `isAlone`: refused beside another operator of its condition;
 *   `isFieldValue`: the operand is a value of the field, which a transform of values rewrites.
 * Geometry is checked for its outer shape only: a geospatial operand's coordinates are mongod's to judge.
 */

/** The rules a filter operator's operand is checked by. */
export type FilterOperandKind =
	| 'all'
	| 'bits'
	| 'comment'
	| 'condition'
	| 'distance'
	| 'equality'
	| 'exists'
	| 'expression'
	| 'filters'
	| 'geoIntersects'
	| 'geometry'
	| 'geoWithin'
	| 'jsonSchema'
	| 'match'
	| 'mod'
	| 'near'
	| 'options'
	| 'range'
	| 'regex'
	| 'sampleRate'
	| 'size'
	| 'text'
	| 'type'
	| 'values'
	| 'where';

export interface FilterOperatorSpec {
	category: 'array' | 'bitwise' | 'comparison' | 'element' | 'evaluation' | 'geospatial' | 'logical' | 'miscellaneous',
	isAlone?: true,
	isFieldValue?: true,
	isTopLevelOnly?: true,
	operand: FilterOperandKind,
	place: 'field' | 'geometry' | 'top'
}

export const FILTER_OPERATORS = {
	$all: { category: 'array', isFieldValue: true, operand: 'all', place: 'field' },
	$and: { category: 'logical', operand: 'filters', place: 'top' },
	$bitsAllClear: { category: 'bitwise', operand: 'bits', place: 'field' },
	$bitsAllSet: { category: 'bitwise', operand: 'bits', place: 'field' },
	$bitsAnyClear: { category: 'bitwise', operand: 'bits', place: 'field' },
	$bitsAnySet: { category: 'bitwise', operand: 'bits', place: 'field' },
	$box: { category: 'geospatial', operand: 'geometry', place: 'geometry' },
	$center: { category: 'geospatial', operand: 'geometry', place: 'geometry' },
	$centerSphere: { category: 'geospatial', operand: 'geometry', place: 'geometry' },
	$comment: { category: 'miscellaneous', operand: 'comment', place: 'top' },
	$elemMatch: { category: 'array', operand: 'match', place: 'field' },
	$eq: { category: 'comparison', isFieldValue: true, operand: 'equality', place: 'field' },
	$exists: { category: 'element', operand: 'exists', place: 'field' },
	$expr: { category: 'evaluation', isTopLevelOnly: true, operand: 'expression', place: 'top' },
	$geoIntersects: { category: 'geospatial', isAlone: true, operand: 'geoIntersects', place: 'field' },
	$geometry: { category: 'geospatial', operand: 'geometry', place: 'geometry' },
	$geoWithin: { category: 'geospatial', isAlone: true, operand: 'geoWithin', place: 'field' },
	$gt: { category: 'comparison', isFieldValue: true, operand: 'range', place: 'field' },
	$gte: { category: 'comparison', isFieldValue: true, operand: 'range', place: 'field' },
	$in: { category: 'comparison', isFieldValue: true, operand: 'values', place: 'field' },
	$jsonSchema: { category: 'evaluation', operand: 'jsonSchema', place: 'top' },
	$lt: { category: 'comparison', isFieldValue: true, operand: 'range', place: 'field' },
	$lte: { category: 'comparison', isFieldValue: true, operand: 'range', place: 'field' },
	$maxDistance: { category: 'geospatial', operand: 'distance', place: 'field' },
	$minDistance: { category: 'geospatial', operand: 'distance', place: 'field' },
	$mod: { category: 'evaluation', operand: 'mod', place: 'field' },
	$ne: { category: 'comparison', isFieldValue: true, operand: 'range', place: 'field' },
	$near: { category: 'geospatial', operand: 'near', place: 'field' },
	$nearSphere: { category: 'geospatial', operand: 'near', place: 'field' },
	$nin: { category: 'comparison', isFieldValue: true, operand: 'values', place: 'field' },
	$nor: { category: 'logical', operand: 'filters', place: 'top' },
	$not: { category: 'logical', operand: 'condition', place: 'field' },
	$options: { category: 'evaluation', operand: 'options', place: 'field' },
	$or: { category: 'logical', operand: 'filters', place: 'top' },
	$polygon: { category: 'geospatial', operand: 'geometry', place: 'geometry' },
	$regex: { category: 'evaluation', operand: 'regex', place: 'field' },
	$sampleRate: { category: 'miscellaneous', isTopLevelOnly: true, operand: 'sampleRate', place: 'top' },
	$size: { category: 'array', operand: 'size', place: 'field' },
	$text: { category: 'evaluation', isTopLevelOnly: true, operand: 'text', place: 'top' },
	$type: { category: 'element', operand: 'type', place: 'field' },
	$uniqueDocs: { category: 'geospatial', operand: 'geometry', place: 'geometry' },
	$where: { category: 'evaluation', isTopLevelOnly: true, operand: 'where', place: 'top' }
} as const satisfies Record<`$${string}`, FilterOperatorSpec>;

/** The specifiers `$geoWithin` takes one of; `$geoIntersects` takes `$geometry` alone. */
export const GEO_WITHIN_SHAPES = ['$box', '$center', '$centerSphere', '$geometry', '$polygon'] as const;

/** The flags `$options` and a regex may carry. */
export const REGEX_FLAGS = 'imsux';

export type FieldOperator = { [K in keyof typeof FILTER_OPERATORS]: typeof FILTER_OPERATORS[K]['place'] extends 'field' ? K : never }[keyof typeof FILTER_OPERATORS];

export type FilterOperatorName = keyof typeof FILTER_OPERATORS;

export type TopOperator = { [K in keyof typeof FILTER_OPERATORS]: typeof FILTER_OPERATORS[K]['place'] extends 'top' ? K : never }[keyof typeof FILTER_OPERATORS];

export function isFieldOperator(key: string): key is FieldOperator {
	return Object.hasOwn(FILTER_OPERATORS, key) && FILTER_OPERATORS[key as FilterOperatorName].place === 'field';
}

export function isTopOperator(key: string): key is TopOperator {
	return Object.hasOwn(FILTER_OPERATORS, key) && FILTER_OPERATORS[key as FilterOperatorName].place === 'top';
}
