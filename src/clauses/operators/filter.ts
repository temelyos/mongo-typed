/**
 * The query operators of MongoDB 8.0 (`MONGODB_VERSION`)
 * (https://www.mongodb.com/docs/v8.0/reference/operator/query/), by where they sit and what they take:
 * - `top`: a key of a filter beside field paths (`$and`, `$expr`, `$text`, ...);
 * - `field`: a key of a field's condition (`$eq`, `$in`, `$near`, ...);
 * - `geometry`: a key inside a geospatial operator's operand, kept as part of that operand.
 *
 * Operands: `value` is one value; `values` a list of them; `filters` a nonempty list of filters; `expression` an
 * aggregation expression; `condition` a condition (`$not`); `match` an element filter or condition (`$elemMatch`);
 * `all` a list of values or of `$elemMatch` conditions. `isFieldValue` marks the operands that are values of the
 * field itself, which a transform of field values rewrites.
 */

export interface FilterOperatorSpec {
	category: 'array' | 'bitwise' | 'comparison' | 'element' | 'evaluation' | 'geospatial' | 'logical' | 'miscellaneous',
	isFieldValue?: true,
	operand: 'all' | 'condition' | 'expression' | 'filters' | 'match' | 'value' | 'values',
	place: 'field' | 'geometry' | 'top'
}

// eslint-disable-next-line @temelyos/naming-convention -- Named as MongoDB's operator tables are, beside UNSAFE_KEYS and UPDATE_STAGES.
export const FILTER_OPERATORS = {
	$all: { category: 'array', isFieldValue: true, operand: 'all', place: 'field' },
	$and: { category: 'logical', operand: 'filters', place: 'top' },
	$bitsAllClear: { category: 'bitwise', operand: 'value', place: 'field' },
	$bitsAllSet: { category: 'bitwise', operand: 'value', place: 'field' },
	$bitsAnyClear: { category: 'bitwise', operand: 'value', place: 'field' },
	$bitsAnySet: { category: 'bitwise', operand: 'value', place: 'field' },
	$box: { category: 'geospatial', operand: 'value', place: 'geometry' },
	$center: { category: 'geospatial', operand: 'value', place: 'geometry' },
	$centerSphere: { category: 'geospatial', operand: 'value', place: 'geometry' },
	$comment: { category: 'miscellaneous', operand: 'value', place: 'top' },
	$elemMatch: { category: 'array', operand: 'match', place: 'field' },
	$eq: { category: 'comparison', isFieldValue: true, operand: 'value', place: 'field' },
	$exists: { category: 'element', operand: 'value', place: 'field' },
	$expr: { category: 'evaluation', operand: 'expression', place: 'top' },
	$geoIntersects: { category: 'geospatial', operand: 'value', place: 'field' },
	$geometry: { category: 'geospatial', operand: 'value', place: 'geometry' },
	$geoWithin: { category: 'geospatial', operand: 'value', place: 'field' },
	$gt: { category: 'comparison', isFieldValue: true, operand: 'value', place: 'field' },
	$gte: { category: 'comparison', isFieldValue: true, operand: 'value', place: 'field' },
	$in: { category: 'comparison', isFieldValue: true, operand: 'values', place: 'field' },
	$jsonSchema: { category: 'evaluation', operand: 'value', place: 'top' },
	$lt: { category: 'comparison', isFieldValue: true, operand: 'value', place: 'field' },
	$lte: { category: 'comparison', isFieldValue: true, operand: 'value', place: 'field' },
	$maxDistance: { category: 'geospatial', operand: 'value', place: 'field' },
	$minDistance: { category: 'geospatial', operand: 'value', place: 'field' },
	$mod: { category: 'evaluation', operand: 'value', place: 'field' },
	$ne: { category: 'comparison', isFieldValue: true, operand: 'value', place: 'field' },
	$near: { category: 'geospatial', operand: 'value', place: 'field' },
	$nearSphere: { category: 'geospatial', operand: 'value', place: 'field' },
	$nin: { category: 'comparison', isFieldValue: true, operand: 'values', place: 'field' },
	$nor: { category: 'logical', operand: 'filters', place: 'top' },
	$not: { category: 'logical', operand: 'condition', place: 'field' },
	$options: { category: 'evaluation', operand: 'value', place: 'field' },
	$or: { category: 'logical', operand: 'filters', place: 'top' },
	$polygon: { category: 'geospatial', operand: 'value', place: 'geometry' },
	$regex: { category: 'evaluation', operand: 'value', place: 'field' },
	$sampleRate: { category: 'miscellaneous', operand: 'value', place: 'top' },
	$size: { category: 'array', operand: 'value', place: 'field' },
	$text: { category: 'evaluation', operand: 'value', place: 'top' },
	$type: { category: 'element', operand: 'value', place: 'field' },
	$uniqueDocs: { category: 'geospatial', operand: 'value', place: 'geometry' },
	$where: { category: 'evaluation', operand: 'value', place: 'top' }
} as const satisfies Record<`$${string}`, FilterOperatorSpec>;

export type FieldOperator = { [K in keyof typeof FILTER_OPERATORS]: typeof FILTER_OPERATORS[K]['place'] extends 'field' ? K : never }[keyof typeof FILTER_OPERATORS];

export type FilterOperatorName = keyof typeof FILTER_OPERATORS;

export type TopOperator = { [K in keyof typeof FILTER_OPERATORS]: typeof FILTER_OPERATORS[K]['place'] extends 'top' ? K : never }[keyof typeof FILTER_OPERATORS];

export function isFieldOperator(key: string): key is FieldOperator {
	return Object.hasOwn(FILTER_OPERATORS, key) && FILTER_OPERATORS[key as FilterOperatorName].place === 'field';
}

export function isTopOperator(key: string): key is TopOperator {
	return Object.hasOwn(FILTER_OPERATORS, key) && FILTER_OPERATORS[key as FilterOperatorName].place === 'top';
}
