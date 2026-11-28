/**
 * The aggregation stages of MongoDB 8.0 (`MONGODB_VERSION`)
 * (https://www.mongodb.com/docs/v8.0/reference/operator/aggregation-pipeline/). `inUpdate` marks the stages an update
 * pipeline takes (https://www.mongodb.com/docs/v8.0/tutorial/update-documents-with-aggregation-pipeline/); `readsAs`
 * names the stage MongoDB says it reads one as, where it names that one refusing it in an update.
 */

export interface StageSpec {
	inUpdate?: true,
	readsAs?: `$${string}`
}

export const UPDATE_STAGES = ['$addFields', '$project', '$replaceRoot', '$replaceWith', '$set', '$unset'] as const;

// eslint-disable-next-line @temelyos/naming-convention -- Named as MongoDB's operator tables are, beside UNSAFE_KEYS and UPDATE_STAGES.
export const STAGES = {
	$addFields: { inUpdate: true },
	$bucket: { readsAs: '$group' },
	$bucketAuto: {},
	$changeStream: {},
	$changeStreamSplitLargeEvent: {},
	$collStats: {},
	$count: { readsAs: '$group' },
	$currentOp: {},
	$densify: {},
	$documents: {},
	$facet: {},
	$fill: {},
	$geoNear: {},
	$graphLookup: {},
	$group: {},
	$indexStats: {},
	$limit: {},
	$listLocalSessions: {},
	$listSampledQueries: {},
	$listSearchIndexes: {},
	$listSessions: {},
	$lookup: {},
	$match: {},
	$merge: {},
	$out: {},
	$planCacheStats: {},
	$project: { inUpdate: true },
	$querySettings: {},
	$queryStats: {},
	$redact: {},
	$replaceRoot: { inUpdate: true },
	$replaceWith: { inUpdate: true },
	$sample: {},
	$search: {},
	$searchMeta: {},
	$set: { inUpdate: true },
	$setWindowFields: {},
	$shardedDataDistribution: {},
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
