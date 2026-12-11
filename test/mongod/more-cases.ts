/**
 * Probes generated from the tables (every expression operator's arity, every stage inside an update) and the depth
 * limits, beside more hand-written ones.
 */
import type { ProbeCase } from './cases.js';

import { EXPR_OPERATORS } from '../../src/clauses/operators/expression.js';
import { ordered } from './cases.js';

const point = { $geometry: { coordinates: [1, 2], type: 'Point' } };

/** A small spec each stage takes, to ask whether an update takes the stage. */
const STAGE_SPECS: Record<string, unknown> = {
	$addFields: { a: 1 },
	$bucket: { boundaries: [0, 1], groupBy: '$a' },
	$bucketAuto: { buckets: 1, groupBy: '$a' },
	$changeStream: {},
	$changeStreamSplitLargeEvent: {},
	$collStats: {},
	$count: 'n',
	$currentOp: {},
	$densify: { field: 'a', range: { bounds: 'full', step: 1 } },
	$documents: [],
	$facet: { a: [] },
	$fill: { output: { a: { value: 1 } } },
	$geoNear: { distanceField: 'd', near: [0, 0] },
	$graphLookup: { as: 'g', connectFromField: 'a', connectToField: 'b', from: 'c', startWith: '$a' },
	$group: { _id: 1 },
	$indexStats: {},
	$limit: 1,
	$listClusterCatalog: {},
	$listLocalSessions: {},
	$listSampledQueries: {},
	$listSearchIndexes: {},
	$listSessions: {},
	$lookup: { as: 'l', foreignField: 'b', from: 'c', localField: 'a' },
	$match: {},
	$merge: 'c',
	$out: 'c',
	$planCacheStats: {},
	$project: { a: 1 },
	$querySettings: {},
	$queryStats: {},
	$rankFusion: { input: { pipelines: {} } },
	$redact: '$$KEEP',
	$replaceRoot: { newRoot: '$$ROOT' },
	$replaceWith: '$$ROOT',
	$sample: { size: 1 },
	$search: {},
	$searchMeta: {},
	$set: { a: 1 },
	$setWindowFields: { output: {} },
	$shardedDataDistribution: {},
	$skip: 1,
	$sort: { a: 1 },
	$sortByCount: '$a',
	$unionWith: 'c',
	$unset: 'a',
	$unwind: '$a',
	$vectorSearch: {}
};

export function moreProbes(bson: any): ProbeCase[] {
	const { Binary, Decimal128, Double, Int32, Long } = bson;
	const filters: [string, unknown][] = [
		['$text with wrongly typed options', { $text: { $caseSensitive: 1, $search: 'x' } }],
		['$text language number', { $text: { $language: 1, $search: 'x' } }],
		['$text under $not', { b: { $not: { $text: { $search: 'x' } } } }],
		['$size Double wrapper', { a: { $size: new Double(2) } }],
		['$size Decimal128', { a: { $size: Decimal128.fromString('2') } }],
		['$type Long code', { a: { $type: Long.fromNumber(2) } }],
		['$type number alias', { a: { $type: 'number' } }],
		['$type number alias in a list', { a: { $type: ['number', 'string'] } }],
		['$jsonSchema bsonType number alias', { $jsonSchema: { properties: { a: { bsonType: 'number' } } } }],
		['$jsonSchema bsonType boolean', { $jsonSchema: { properties: { a: { bsonType: 'boolean' } } } }],
		['$type -1', { a: { $type: -1 } }],
		['$type 127', { a: { $type: 127 } }],
		['$type 20', { a: { $type: 20 } }],
		['$type 2.5', { a: { $type: 2.5 } }],
		['$mod Long', { a: { $mod: [Long.fromNumber(2), 0] } }],
		['$mod fraction', { a: { $mod: [2.5, 0] } }],
		['$mod NaN', { a: { $mod: [Number.NaN, 0] } }],
		['$bitsAllSet Long', { a: { $bitsAllSet: Long.fromNumber(5) } }],
		['$bitsAllSet Binary', { a: { $bitsAllSet: new Binary(Buffer.from([1])) } }],
		['$bitsAllSet positions with Long', { a: { $bitsAllSet: [Long.fromNumber(1)] } }],
		['$bitsAllSet positions with fraction', { a: { $bitsAllSet: [1.5] } }],
		['$bitsAllSet empty positions', { a: { $bitsAllSet: [] } }],
		['$options m', { a: { $options: 'm', $regex: 'a' } }],
		['$options x', { a: { $options: 'x', $regex: 'a' } }],
		['$options s', { a: { $options: 's', $regex: 'a' } }],
		['$options u', { a: { $options: 'u', $regex: 'a' } }],
		['$options imxs', { a: { $options: 'imxs', $regex: 'a' } }],
		['$options empty', { a: { $options: '', $regex: 'a' } }],
		['$regex RegExp flag u', { a: { $regex: /a/u } }],
		['$regex RegExp flag g', { a: { $regex: /a/g } }],
		['$in RegExp with flag', { a: { $in: [/a/i] } }],
		['$lte RegExp', { a: { $lte: /a/ } }],
		['$not with $regex', { a: { $not: { $regex: 'a' } } }],
		['$not with $options alone', { a: { $not: { $options: 'i' } } }],
		['$elemMatch with $not', { a: { $elemMatch: { $not: { $gt: 1 } } } }],
		['$elemMatch with $and', { a: { $elemMatch: { $and: [{ b: 1 }] } } }],
		['$elemMatch mixing $and and an operator', { a: { $elemMatch: { $and: [{ b: 1 }], $gt: 1 } } }],
		['$all elemMatch with another key', { a: { $all: [{ $elemMatch: { b: 1 }, c: 1 }] } }],
		['$near and $nearSphere', { loc: { $near: point, $nearSphere: point } }],
		['$near legacy with $minDistance first', { pt: { $minDistance: 1, $near: [1, 2] } }],
		['$nearSphere legacy', { pt: { $nearSphere: [1, 2] } }],
		['$near number', { loc: { $near: 1 } }],
		['$near under $and', { $and: [{ loc: { $near: point } }] }],
		['$near in a nested $and', { $and: [{ $and: [{ loc: { $near: point } }] }] }],
		['$near under $nor', { $nor: [{ loc: { $near: point } }] }],
		['$geoWithin centerSphere', { loc: { $geoWithin: { $centerSphere: [[0, 0], 1] } } }],
		['$geoWithin polygon', { pt: { $geoWithin: { $polygon: [[0, 0], [0, 1], [1, 1]] } } }],
		['$geoWithin with $uniqueDocs', { pt: { $geoWithin: { $box: [[0, 0], [1, 1]], $uniqueDocs: true } } }],
		['$geoWithin number', { pt: { $geoWithin: 1 } }],
		['$geoIntersects with $maxDistance', { loc: { $geoIntersects: point, $maxDistance: 1 } }],
		['$geoWithin under $or', { $or: [{ pt: { $geoWithin: { $box: [[0, 0], [1, 1]] } } }, { _id: 1 }] }],
		['$geoWithin under $not', { pt: { $not: { $geoWithin: { $box: [[0, 0], [1, 1]] } } } }],
		['$geoIntersects and $geoWithin', { loc: { $geoIntersects: point, $geoWithin: { $centerSphere: [[0, 0], 1] } } }],
		['$text twice in $or', { $or: [{ $text: { $search: 'x' } }, { $text: { $search: 'y' } }] }],
		['$text in a nested $and', { $and: [{ $and: [{ $text: { $search: 'x' } }] }] }],
		['$text with legacy $nearSphere', { $text: { $search: 'x' }, pt: { $nearSphere: [1, 2] } }],
		['$comment $-key', { $comment: { $x: 1 } }],
		['$exists $-key', { a: { $exists: { $x: 1 } } }],
		['$where in $or', { $or: [{ $where: 'true' }, { _id: 1 }] }],
		['$expr in $or', { $or: [{ $expr: true }, { _id: 1 }] }],
		['$jsonSchema in $or', { $or: [{ $jsonSchema: {} }, { _id: 1 }] }],
		['$jsonSchema empty', { $jsonSchema: {} }],
		['$sampleRate in $and', { $and: [{ $sampleRate: 0.5 }] }],
		['$sampleRate under $elemMatch', { a: { $elemMatch: { $sampleRate: 0.5 } } }],
		['$sampleRate Long', { $sampleRate: Long.fromNumber(1) }],
		['$sampleRate 0', { $sampleRate: 0 }],
		['undefined value', { a: undefined }],
		['$in undefined', { a: { $in: [undefined] } }],
		['$in of 1 and Long 1', { a: { $in: [1, Long.fromNumber(1)] } }],
		['digit key in a value', { a: { 0: 1, b: 2 } }],
		['empty $in', { a: { $in: [] } }],
		['empty key in a value', { a: { '': 1 } }],
		['dotted key in a value', { a: { 'b.c': 1 } }],
		['$-key deep in a value', { a: { b: { $c: 1 } } }]
	];
	const expressions: [string, unknown][] = [
		['$let CURRENT', { $let: { in: '$a', vars: { CURRENT: '$b' } } }],
		['$let ROOT', { $let: { in: '$$ROOT', vars: { ROOT: '$b' } } }],
		['$let NOW', { $let: { in: '$$NOW', vars: { NOW: 1 } } }],
		['$let underscore first', { $let: { in: '$$_a', vars: { _a: 1 } } }],
		['$let unicode first', { $let: { in: '$$été', vars: { 'été': 1 } } }],
		['$let digit inside', { $let: { in: '$$a1', vars: { a1: 1 } } }],
		['$let underscore inside', { $let: { in: '$$a_b', vars: { a_b: 1 } } }],
		['$let empty name', { $let: { in: 1, vars: { '': 1 } } }],
		['$let dash', { $let: { in: 1, vars: { 'a-b': 1 } } }],
		['$let in reads outer', { $let: { in: { $let: { in: '$$a', vars: { b: 1 } } }, vars: { a: 1 } } }],
		['$let vars read each other', { $let: { in: 1, vars: { a: 1, b: '$$a' } } }],
		['$map as CURRENT', { $map: { as: 'CURRENT', in: '$a', input: [1] } }],
		['$map this', { $map: { in: '$$this', input: [1] } }],
		['$map this outside', { $add: [{ $map: { in: '$$this', input: [1] } }, '$$this'] }],
		['$filter this in limit', { $filter: { cond: true, input: [1], limit: '$$this' } }],
		['$reduce value', { $reduce: { in: { $add: ['$$value', '$$this'] }, initialValue: 0, input: [1] } }],
		['$reduce as', { $reduce: { as: 'x', in: 1, initialValue: 0, input: [1] } }],
		['$$DESCEND', '$$DESCEND'],
		['$$PRUNE', '$$PRUNE'],
		['$$KEEP', '$$KEEP'],
		['$$SEARCH_META', '$$SEARCH_META'],
		['$$USER_ROLES', '$$USER_ROLES'],
		['$$REMOVE', '$$REMOVE'],
		['$$ROOT.a', '$$ROOT.a'],
		['$$CURRENT', '$$CURRENT'],
		['$$ alone', '$$'],
		['$ alone', '$'],
		['$a. trailing', '$a.'],
		['$a..b', '$a..b'],
		['$__proto__', '$__proto__'],
		['$a.$b', '$a.$b'],
		['$$foo.bar undefined', '$$foo.bar'],
		['$getField string with dot', { $getField: 'a.b' }],
		['$getField string with $', { $getField: '$a' }],
		['$getField field expression', { $getField: { field: { $concat: ['a', 'b'] }, input: '$$ROOT' } }],
		['$getField field number', { $getField: { field: 1, input: '$$ROOT' } }],
		['$setField field $-string literal', { $setField: { field: { $literal: '$a' }, input: '$$ROOT', value: 1 } }],
		['$setField field number', { $setField: { field: 1, input: '$$ROOT', value: 1 } }],
		['$unsetField field computed', { $unsetField: { field: '$a', input: '$$ROOT' } }],
		['$median no method', { $median: { input: [1] } }],
		['$percentile exact', { $percentile: { input: [1], method: 'exact', p: [0.5] } }],
		['$percentile p number', { $percentile: { input: [1], method: 'approximate', p: 0.5 } }],
		['$sortArray -1', { $sortArray: { input: [1], sortBy: -1 } }],
		['$sortArray object with 2', { $sortArray: { input: [{ a: 1 }], sortBy: { a: 2 } } }],
		['$sortArray Long', { $sortArray: { input: [1], sortBy: Long.fromNumber(1) } }],
		['$sortArray textScore', { $sortArray: { input: [{ a: 1 }], sortBy: { a: { $meta: 'textScore' } } } }],
		['$meta searchHighlights', { $meta: 'searchHighlights' }],
		['$meta searchScoreDetails', { $meta: 'searchScoreDetails' }],
		['$meta searchSequenceToken', { $meta: 'searchSequenceToken' }],
		['$meta randVal', { $meta: 'randVal' }],
		['$meta sortKey', { $meta: 'sortKey' }],
		['$meta geoNearDistance', { $meta: 'geoNearDistance' }],
		['$meta geoNearPoint', { $meta: 'geoNearPoint' }],
		['$meta recordId', { $meta: 'recordId' }],
		['$meta number', { $meta: 1 }],
		['$switch branch extra key', { $switch: { branches: [{ case: true, other: 1, then: 1 }] } }],
		['$switch branch not object', { $switch: { branches: [1] } }],
		['$dateFromParts iso with month', { $dateFromParts: { isoWeekYear: 2020, month: 1 } }],
		['$dateFromParts year with isoWeek', { $dateFromParts: { isoWeek: 1, year: 2020 } }],
		['$dateFromParts year with timezone', { $dateFromParts: { timezone: 'UTC', year: 2020 } }],
		['$cond named extra key', { $cond: { else: 1, if: true, other: 1, then: 1 } }],
		['$zip no inputs', { $zip: {} }],
		['$zip inputs not a list', { $zip: { inputs: 1 } }],
		['$filter no input', { $filter: { cond: true } }],
		['$map no in', { $map: { input: [1] } }],
		['$let no vars', { $let: { in: 1 } }],
		['$let vars not an object', { $let: { in: 1, vars: 1 } }],
		['$reduce no initialValue', { $reduce: { in: 1, input: [1] } }],
		['$function args not a list', { $function: { args: 1, body: 'f', lang: 'js' } }],
		['$function lang other', { $function: { args: [], body: 'f', lang: 'py' } }],
		['$function no args', { $function: { body: 'f', lang: 'js' } }],
		['$convert no to', { $convert: { input: 1 } }],
		['$dateAdd no unit', { $dateAdd: { amount: 1, startDate: '$$NOW' } }],
		['$regexMatch no regex', { $regexMatch: { input: 'a' } }],
		['$trim no input', { $trim: { chars: 'a' } }],
		['$replaceAll no find', { $replaceAll: { input: 'a', replacement: 'b' } }],
		['$firstN no n', { $firstN: { input: [1] } }],
		['document with a digit key', { $mergeObjects: [{ 0: '$a', b: 1 }] }],
		['document with an empty key', { $mergeObjects: [{ '': 1 }] }],
		['document with a unicode key', { $mergeObjects: [{ 'é': 1 }] }],
		['$dayOfMonth list of one', { $dayOfMonth: ['$a'] }],
		['$dayOfMonth named with timezone', { $dayOfMonth: { date: '$a', timezone: 'UTC' } }],
		['$dayOfMonth named extra key', { $dayOfMonth: { date: '$a', other: 1 } }],
		['$getField list', { $getField: ['a'] }],
		['$cond list of two', { $cond: [true, 1] }]
	];
	const updates: [string, unknown, (readonly object[])?][] = [
		['$set positional twice in a path', { $set: { 'a.$[].b.$[]': 1 } }],
		['$set filtered positional upper case', { $set: { 'a.$[E]': 1 } }, [{ E: 1 }]],
		['$set positional and all', { $set: { 'a.$.b.$[]': 1 } }],
		['$set digits after positional', { $set: { 'a.$.0': 1 } }],
		['$inc bigint', { $inc: { a: 1n } }],
		['$bit xor', { $bit: { a: { xor: 1 } } }],
		['$bit and or xor', { $bit: { a: { and: 1, or: 2, xor: 3 } } }],
		['$bit Int32', { $bit: { a: { and: new Int32(1) } } }],
		['$bit string', { $bit: { a: { and: '1' } } }],
		['$bit not an object', { $bit: { a: 1 } }],
		['$push $sort -1 Long', { $push: { a: { $each: [1], $sort: Long.fromNumber(-1) } } }],
		['$push $sort Double', { $push: { a: { $each: [1], $sort: new Double(1) } } }],
		['$push $sort object Long', { $push: { a: { $each: [{ b: 1 }], $sort: { b: Long.fromNumber(1) } } } }],
		['$push $sort object $-key', { $push: { a: { $each: [{ b: 1 }], $sort: { $b: 1 } } } }],
		['$push $position negative', { $push: { a: { $each: [1], $position: -1 } } }],
		['$push $slice negative', { $push: { a: { $each: [1], $slice: -2 } } }],
		['$push $each not a list', { $push: { a: { $each: 1 } } }],
		['$push no $each', { $push: { a: { $position: 0 } } }],
		['$push $each with a $-key value', { $push: { a: { $each: [{ $b: 1 }] } } }],
		['$addToSet $each with $slice', { $addToSet: { a: { $each: [1], $slice: 1 } } }],
		['$pop Int32', { $pop: { a: new Int32(1) } }],
		['$pop Decimal128', { $pop: { a: Decimal128.fromString('1') } }],
		['$pop 1.5', { $pop: { a: 1.5 } }],
		['$currentDate true string', { $currentDate: { a: 'true' } }],
		['$currentDate $type extra', { $currentDate: { a: { $type: 'date', x: 1 } } }],
		['$unset $-key value', { $unset: { a: { $b: 1 } } }],
		['$rename to positional', { $rename: { a: 'b.$' } }],
		['$rename to a path below', { $rename: { a: 'a.b' } }],
		['$rename empty target', { $rename: { a: '' } }],
		['$set $[] at the top', { $set: { '$[]': 1 } }],
		['$set two operators one path', { $inc: { a: 1 }, $set: { a: 1 } }],
		['$set filtered and plain at one list', { $set: ordered(['a.$[e].b', 1], ['a.0.c', 1]) }, [{ e: 1 }]],
		['$set two filtered at one list', { $set: { 'a.$[e].b': 1, 'a.$[f].b': 1 } }, [{ e: 1 }, { f: 2 }]],
		['$set all and filtered at one list', { $set: { 'a.$[].b': 1, 'a.$[e].c': 1 } }, [{ e: 1 }]],
		['array filter two identifiers', { $set: { 'a.$[e].b': 1 } }, [{ e: 1, f: 2 }]],
		['array filter in $or', { $set: { 'a.$[e].b': 1 } }, [{ $or: [{ 'e.c': 1 }, { 'e.c': 2 }] }]],
		['array filter with $expr', { $set: { 'a.$[e].b': 1 } }, [{ $expr: true, e: 1 }]],
		['array filter with a positional segment', { $set: { 'a.$[e].b': 1 } }, [{ 'e.$': 1 }]],
		['array filter duplicate', { $set: { 'a.$[e].b': 1 } }, [{ e: 1 }, { e: 2 }]],
		['array filter without an identifier', { $set: { 'a.$[e].b': 1 } }, [{ $and: [{ e: 1 }] }, { $comment: 'x' }]],
		['pipeline $set nested dotted', [{ $set: { a: { 'b.c': 1 } } }]],
		['pipeline $set empty', [{ $set: {} }]],
		['pipeline $unset string', [{ $unset: 'a' }]],
		['pipeline $unset nested', [{ $unset: ['a', 'a.b'] }]],
		['pipeline $project exclusion', [{ $project: { a: 0 } }]],
		['pipeline $replaceWith object', [{ $replaceWith: { a: 1 } }]],
		['pipeline $replaceRoot extra key', [{ $replaceRoot: { newRoot: '$$ROOT', x: 1 } }]],
		['pipeline $$NOW', [{ $set: { a: '$$NOW' } }]],
		['pipeline undefined variable', [{ $set: { a: '$$foo' } }]],
		['pipeline $literal $-key', [{ $set: { a: { $literal: { $b: 1 } } } }]],
		['pipeline stage not an object', [1]],
		['pipeline array filters', [{ $set: { a: 1 } }], [{ e: 1 }]]
	];
	const projections: [string, unknown][] = [
		['$slice Double', { a: { $slice: new Double(1) } }],
		['$slice Int32 pair', { a: { $slice: [new Int32(1), new Int32(2)] } }],
		['$slice negative limit', { a: { $slice: [1, -1] } }],
		['$slice three', { a: { $slice: [1, 2, 3] } }],
		['$slice string', { a: { $slice: 'x' } }],
		['$slice fraction', { a: { $slice: 1.5 } }],
		['$slice in an exclusion', { a: { $slice: 1 }, b: 0 }],
		['$elemMatch with $text', { a: { $elemMatch: { $text: { $search: 'x' } } } }],
		['$elemMatch not an object', { a: { $elemMatch: 1 } }],
		['$elemMatch twice', { a: { $elemMatch: { b: 1 } }, c: { $elemMatch: { d: 1 } } }],
		['$meta in an exclusion', { a: 0, s: { $meta: 'indexKey' } }],
		['positional with $slice', { 'a.$': 1, 'b': { $slice: 1 } }],
		['positional and another field', { 'a.$': 1, 'b': 1 }],
		['positional true', { 'a.$': true }],
		['positional 2', { 'a.$': 2 }],
		['positional with an expression', { 'a.$': { $add: [1] } }],
		['positional and its parent', { 'a': 1, 'a.$': 1 }],
		['_id 0 and inclusion', { _id: 0, a: 1 }],
		['_id 1 and exclusion', { _id: 1, a: 0 }],
		['_id expression and exclusion', { _id: { $add: [1] }, a: 0 }],
		['nested inclusion', { a: { b: 1 } }],
		['nested $meta', { a: { b: { $meta: 'indexKey' } } }],
		['string value', { a: 'x' }],
		['$-string value', { a: '$b' }],
		['null value', { a: null }],
		['array value', { a: [1, 2] }],
		['expression with an undefined variable', { a: '$$foo' }],
		['$ field', { a: { $b: 1 } }],
		['$-prefixed path', { $a: 1 }]
	];
	const documents: [string, unknown][] = [
		['$-prefixed top-level key', { $a: 1 }],
		['$ alone as a key', { $: 1 }],
		['digit keys', { 0: 1, a: { 1: 2 } }],
		['unicode key', { 'é': 1 }],
		['_id array', { _id: [1] }],
		['_id regex', { _id: /a/ }],
		['$-key in an array', { a: [{ $b: 1 }] }]
	];

	for (const depth of [98, 99, 100, 101, 102, 120, 150, 199, 200, 201]) {
		filters.push([`depth ${depth}`, nestedObject(depth)]);
		expressions.push([`depth ${depth}`, nestedExpression(depth)]);
		documents.push([`depth ${depth}`, nestedObject(depth)]);
		updates.push([`depth ${depth}`, { $set: { a: nestedObject(depth) } }]);
		projections.push([`depth ${depth}`, nestedObject(depth)]);
	}

	for (const [stage, spec] of Object.entries(STAGE_SPECS)) updates.push([`stage ${stage}`, [{ [stage]: spec }]]);

	for (const [op, spec] of Object.entries(EXPR_OPERATORS)) {
		if (spec.shape !== 'args' && spec.shape !== 'either') continue;

		expressions.push([`arity ${op} single`, { [op]: '$f' }]);
		for (let count = 0; count <= 5; count++) expressions.push([`arity ${op} ${count}`, { [op]: Array.from({ length: count }, () => '$f') }]);
	}

	return [
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name, raw })),
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name, raw })),
		...projections.map(([name, raw]) => ({ grammar: 'projection' as const, name, raw })),
		...documents.map(([name, raw]) => ({ grammar: 'document' as const, name, raw }))
	];
}

function nestedExpression(depth: number): unknown {
	let expression: unknown = '$f';

	for (let level = 1; level < depth; level++) expression = { $abs: expression };

	return expression;
}

/** `{ a: { a: ... 1 } }`, `depth` objects deep. */
function nestedObject(depth: number): object {
	let object: object = { a: 1 };

	for (let level = 1; level < depth; level++) object = { a: object };

	return object;
}
