/**
 * The aggregation stages of MongoDB 8.0 (https://www.mongodb.com/docs/v8.0/reference/operator/aggregation-pipeline/).
 * `inUpdate` marks the stages an update pipeline takes
 * (https://www.mongodb.com/docs/v8.0/tutorial/update-documents-with-aggregation-pipeline/). `refusal` is what a
 * standalone mongod 8.0.17 says refusing the stage in an update, where it says more than that the stage
 * `is not allowed to be used within an update`; `readsAs` is the stage it names instead, the one it rewrites it to.
 * `$fill` stays refused: mongod takes it, rewritten to `$set` and `$setWindowFields`, but no update documents it.
 */

export interface StageSpec {
	inUpdate?: true,
	readsAs?: `$${string}`,
	refusal?: string
}

export const UPDATE_STAGES = ['$addFields', '$project', '$replaceRoot', '$replaceWith', '$set', '$unset'] as const;

export const STAGES = {
	$addFields: { inUpdate: true },
	$bucket: { readsAs: '$group' },
	$bucketAuto: {},
	$changeStream: { refusal: 'The $changeStream stage is only supported on replica sets' },
	$changeStreamSplitLargeEvent: { refusal: '$changeStreamSplitLargeEvent can only be used in a $changeStream pipeline' },
	$collStats: {},
	$count: { readsAs: '$group' },
	$currentOp: { refusal: '$currentOp must be run against the \'admin\' database with {aggregate: 1}' },
	$densify: { readsAs: '$sort' },
	$documents: { refusal: '\'$documents\' can only be run with {aggregate: 1}' },
	$facet: {},
	$fill: {},
	$geoNear: {},
	$graphLookup: {},
	$group: {},
	$indexStats: {},
	$limit: {},
	$listClusterCatalog: { refusal: 'The $listClusterCatalog stage must run on a database, not a collection.' },
	$listLocalSessions: { refusal: '$listLocalSessions must be run against the database with {aggregate: 1}, not a collection' },
	$listSampledQueries: { refusal: '$listSampledQueries is not supported on a standalone mongod' },
	$listSearchIndexes: {},
	$listSessions: { refusal: '$listSessions may only be run against config.system.sessions' },
	$lookup: {},
	$match: {},
	$merge: {},
	$out: {},
	$planCacheStats: {},
	$project: { inUpdate: true },
	$querySettings: { refusal: '\'$querySettings\' can only be run with {aggregate: 1}' },
	$queryStats: { refusal: '$queryStats must be run against the \'admin\' database with {aggregate: 1}' },
	$rankFusion: { refusal: '$rankFusion is not allowed with the current configuration. You may need to enable the corresponding feature flag' },
	$redact: {},
	$replaceRoot: { inUpdate: true },
	$replaceWith: { inUpdate: true },
	$sample: {},
	$search: {},
	$searchMeta: { refusal: 'Running search command in non-allowed context (update pipeline)' },
	$set: { inUpdate: true },
	$setWindowFields: { readsAs: '$_internalSetWindowFields' },
	$shardedDataDistribution: { refusal: 'The $shardedDataDistribution stage can only be run on mongoS' },
	$skip: {},
	$sort: {},
	$sortByCount: { readsAs: '$group' },
	$unionWith: {},
	$unset: { inUpdate: true },
	$unwind: {},
	$vectorSearch: {}
} as const satisfies Record<`$${string}`, StageSpec>;

export type StageName = keyof typeof STAGES;

export type UpdateStageName = typeof UPDATE_STAGES[number];

export function isStage(key: string): key is StageName {
	return Object.hasOwn(STAGES, key);
}

export function isUpdateStage(key: string): key is UpdateStageName {
	return (UPDATE_STAGES as readonly string[]).includes(key);
}
