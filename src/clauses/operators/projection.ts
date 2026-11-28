/**
 * The projection operators of MongoDB 8.0 (`MONGODB_VERSION`)
 * (https://www.mongodb.com/docs/v8.0/reference/operator/projection/): `$` as a path's last segment, `$elemMatch`,
 * `$meta` and `$slice`. Any other operator object in a projection is an aggregation expression.
 */

export const PROJECTION_OPERATORS = ['$elemMatch', '$meta', '$slice'] as const;

/** The keywords `$meta` takes (https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/meta/). */
export const META_KEYWORDS = ['indexKey', 'searchHighlights', 'searchScore', 'searchScoreDetails', 'searchSequenceToken', 'textScore', 'vectorSearchScore'] as const;

export type MetaKeyword = typeof META_KEYWORDS[number];

export type ProjectionOperatorName = typeof PROJECTION_OPERATORS[number];

export function isProjectionOperator(key: string): key is ProjectionOperatorName {
	return (PROJECTION_OPERATORS as readonly string[]).includes(key);
}
