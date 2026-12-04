/**
 * More probes, beside cases.ts and more-cases.ts: the rules checked after the first ones, each group by what it probes.
 */
import type { ProbeCase } from './cases.js';

import { ordered } from './cases.js';

const point = { $geometry: { coordinates: [1, 2], type: 'Point' } };
const refWithField = () => ordered(['$ref', 'c'], ['$id', 1], ['x', 1]);
const refWithDb = () => ordered(['$ref', 'c'], ['$id', 1], ['$db', 'd']);
/** `{ $and: [{ $and: [... { a: 1 }] }] }`, `depth` filters deep. */
function nestedAnd(depth: number): object {
	let filter: object = { a: 1 };

	for (let level = 1; level < depth; level++) filter = { $and: [filter] };

	return filter;
}

/** `{ a: { a: ... 1 } }`, `depth` objects deep. */
function nestedObject(depth: number): object {
	let object: object = { a: 1 };

	for (let level = 1; level < depth; level++) object = { a: object };

	return object;
}

/** A dotted path of `count` segments. */
const segments = (count: number) => Array.from({ length: count }, () => 'a').join('.');

export function laterProbes(bson: any): ProbeCase[] {
	const { BSONRegExp, Decimal128, Long } = bson;
	const filters: [string, unknown][] = [
		['$near under a $or of one arm', { $or: [{ loc: { $near: point } }] }],
		['$near under $and of a $or of one arm', { $and: [{ $or: [{ loc: { $near: point } }] }] }],
		['$text under a $or of one arm', { $or: [{ $or: [{ $text: { $search: 'x' } }] }] }],
		['$near under $nor of one arm', { $nor: [{ loc: { $near: point } }] }],
		['DBRef with a field of its own', { ref: refWithField() }],
		['DBRef with $db', { ref: refWithDb() }],
		// What mongod takes.
		['BSONRegExp in $regex', { a: { $regex: new BSONRegExp('x', 'i') } }],
		['BSONRegExp under $not', { a: { $not: new BSONRegExp('x', 'i') } }],
		['BSONRegExp equality', { a: new BSONRegExp('x', 'i') }],
		['$jsonSchema encrypt', { $jsonSchema: { properties: { a: { encrypt: { bsonType: 'string' } } } } }],
		['$near legacy { x, y } point', { pt: { $near: { x: 1, y: 2 } } }],
		['$elemMatch of a DBRef', { a: { $elemMatch: ordered(['$ref', 'c'], ['$id', 1]) } }],
		['empty segment inside', { 'a..b': 1 }],
		['empty last segment', { 'a.': 1 }],
		['empty path', { '': 1 }],
		['empty segment under $elemMatch', { a: { $elemMatch: { 'b..c': 1 } } }],
		// What mongod refuses.
		['BSONRegExp under $ne', { a: { $ne: new BSONRegExp('x', '') } }],
		['BSONRegExp under $gt', { a: { $gt: new BSONRegExp('x', '') } }],
		['BSONRegExp in $in', { a: { $in: [new BSONRegExp('x', '')] } }],
		['$size -1', { a: { $size: -1 } }],
		['$size 2^31', { a: { $size: 2 ** 31 } }],
		['$size Long 2^40', { a: { $size: Long.fromNumber(2 ** 40) } }],
		['$mod divisor 0', { a: { $mod: [0, 1] } }],
		['$mod divisor NaN', { a: { $mod: [Number.NaN, 1] } }],
		['$mod divisor Infinity', { a: { $mod: [Number.POSITIVE_INFINITY, 1] } }],
		['$mod divisor 1e20', { a: { $mod: [1e20, 1] } }],
		['$mod remainder 1e20', { a: { $mod: [2, 1e20] } }],
		['$mod divisor 2.5', { a: { $mod: [2.5, 1] } }],
		['$regex unbalanced (', { a: { $regex: '(' } }],
		['$regex unbalanced [', { a: { $regex: '[' } }],
		['$regex lookbehind', { a: { $regex: '(?<=a)b' } }],
		['RegExp of a pattern JS takes', { a: /\p{L}/u }],
		['$text unknown $language', { $text: { $language: 'klingon', $search: 'x' } }],
		['$text $language none', { $text: { $language: 'none', $search: 'x' } }],
		['$text $language es', { $text: { $language: 'es', $search: 'x' } }],
		['$jsonSchema required a string', { $jsonSchema: { required: 'a' } }],
		['$jsonSchema properties a number', { $jsonSchema: { properties: 1 } }],
		['$jsonSchema minimum a string', { $jsonSchema: { minimum: 'x' } }],
		['$jsonSchema unknown bsonType', { $jsonSchema: { bsonType: 'nope' } }],
		['$jsonSchema type integer', { $jsonSchema: { type: 'integer' } }],
		['$jsonSchema type array of two', { $jsonSchema: { type: ['string', 'null'] } }],
		['$jsonSchema items a number', { $jsonSchema: { items: 1 } }],
		['$jsonSchema enum empty', { $jsonSchema: { enum: [] } }],
		['$jsonSchema pattern bad', { $jsonSchema: { pattern: '(' } }],
		['$jsonSchema maxLength -1', { $jsonSchema: { maxLength: -1 } }],
		['$near []', { loc: { $near: [] } }],
		['$near a string', { loc: { $near: 'x' } }],
		['$near a LineString', { loc: { $near: { $geometry: { coordinates: [[0, 0], [1, 1]], type: 'LineString' } } } }],
		['GeoJSON $near with a sibling $maxDistance', { loc: ordered(['$near', point], ['$maxDistance', 5]) }],
		['$near legacy with a sibling $maxDistance', { pt: ordered(['$near', [1, 2]], ['$maxDistance', 5]) }],
		['$geoWithin $box 5', { pt: { $geoWithin: { $box: 5 } } }],
		['$geoWithin $center a string', { pt: { $geoWithin: { $center: 'x' } } }],
		['$geoWithin $polygon of two', { pt: { $geoWithin: { $polygon: [[0, 0], [1, 1]] } } }],
		['path of 100 segments', { [segments(100)]: 1 }],
		['path of 101 segments', { [segments(101)]: 1 }],
		['path of 150 segments', { [segments(150)]: 1 }],
		['path of 180 segments', { [segments(180)]: 1 }],
		['path of 190 segments', { [segments(190)]: 1 }],
		['path of 182 segments', { [segments(182)]: 1 }],
		['path of 184 segments', { [segments(184)]: 1 }],
		['path of 186 segments', { [segments(186)]: 1 }],
		['path of 188 segments', { [segments(188)]: 1 }],
		['path of 181 segments', { [segments(181)]: 1 }],
		['path of 183 segments', { [segments(183)]: 1 }],
		['path of 185 segments', { [segments(185)]: 1 }],
		['path of 187 segments', { [segments(187)]: 1 }],
		['path of 189 segments', { [segments(189)]: 1 }],
		['path of 198 segments', { [segments(198)]: 1 }],
		['path of 199 segments', { [segments(199)]: 1 }],
		['path of 199 segments, on an absent field', { [`z.${segments(198)}`]: 1 }],
		['path of 200 segments under $elemMatch', { b: { $elemMatch: { [segments(200)]: 1 } } }],
		['path of 200 segments', { [segments(200)]: 1 }]
	];
	const expressions: [string, unknown][] = [
		['$zip useLongestLength a number', { $zip: { inputs: ['$a'], useLongestLength: 1 } }],
		['$zip defaults without useLongestLength', { $zip: { defaults: [1], inputs: ['$a'] } }],
		['$zip inputs a string', { $zip: { inputs: 'x' } }],
		['$zip defaults a string', { $zip: { defaults: 'x', inputs: ['$a'], useLongestLength: true } }],
		['$zip defaults of another length', { $zip: { defaults: [1, 2], inputs: ['$a'], useLongestLength: true } }],
		['$zip inputs a literal list', { $zip: { inputs: [[1, 2]] } }],
		['$zip unknown argument', { $zip: { inputs: ['$a'], x: 1 } }],
		['field path of 199 segments', `$${segments(199)}`],
		['field path of 200 segments', `$${segments(200)}`]
	];
	const updates: [string, unknown, object[]?][] = [
		['$set DBRef with a field of its own', { $set: { ref: refWithField() } }],
		['$set DBRef with $db', { $set: { ref: refWithDb() } }],
		['$pull $sampleRate', { $pull: { a: { $sampleRate: 0.5 } } }],
		['$pull $near', { $pull: { a: { $near: [1, 2] } } }],
		['$pull $jsonSchema', { $pull: { a: { $jsonSchema: {} } } }],
		['$pull $elemMatch of a DBRef', { $pull: { a: { $elemMatch: ordered(['$ref', 'c'], ['$id', 1]) } } }],
		['$near in an array filter', { $set: { 'a.$[e]': 1 } }, [{ e: { $near: [1, 2] } }]],
		['$text in an array filter', { $set: { 'a.$[e]': 1 } }, [{ $text: { $search: 'x' } }]],
		['$push $sort by an empty key', { $push: { a: { $each: [1], $sort: { '': 1 } } } }],
		['$push $sort by an empty segment', { $push: { a: { $each: [1], $sort: { 'b..c': 1 } } } }],
		['$push $sort {}', { $push: { a: { $each: [1], $sort: {} } } }],
		['$set an empty segment', { $set: { 'a..b': 1 } }],
		['$set an empty last segment', { $set: { 'a.': 1 } }],
		['$set an empty path', { $set: { '': 1 } }],
		['$set a value with an empty key', { $set: { a: { '': 1 } } }],
		['$set a path of 199 segments', { $set: { [segments(199)]: 1 } }],
		['$set a path of 200 segments', { $set: { [segments(200)]: 1 } }],
		['an empty update', {}]
	];
	const projections: [string, unknown][] = [
		['an empty segment', { 'a..b': 1 }],
		['an empty path', { '': 1 }],
		['a path of 200 segments', { [segments(200)]: 1 }],
		['a positional beside a path below its array', { 'a.$': 1, 'a.b': 1 }],
		// eslint-disable-next-line perfectionist/sort-objects -- The path below the array first.
		['a path below an array beside its positional', { 'a.b': 1, 'a.$': 1 }],
		['a positional beside its array', { 'a': 1, 'a.$': 1 }],
		['a positional beside another field', { 'a.$': 1, 'b': 1 }]
	];
	const documents: [string, unknown][] = [
		['DBRef with a field of its own', { ref: refWithField() }],
		['DBRef with $db', { ref: refWithDb() }],
		['a nested empty key', { a: { '': 1 } }]
	];
	const seeds: [string, unknown][] = [
		['$in of Long 2^53 + 1 and the double 2^53', { n: { $in: [Long.fromString('9007199254740993'), 9_007_199_254_740_992] } }],
		['$in of Decimal128 0.1 and the double 0.1', { n: { $in: [Decimal128.fromString('0.1'), 0.1] } }],
		['$or of Decimal128 2^53 + 1 and Long 2^53', { $or: [{ n: Decimal128.fromString('9007199254740993') }, { n: Long.fromString('9007199254740992') }] }],
		['$in of Decimal128 1.0, Long 1 and 1', { n: { $in: [Decimal128.fromString('1.0'), Long.fromString('1'), 1] } }],
		['$in of Decimal128 0.5, 0.5 and Decimal128 0.50', { n: { $in: [Decimal128.fromString('0.5'), 0.5, Decimal128.fromString('0.50')] } }],
		['an empty segment', { 'a..b': 1 }]
	];

	for (const depth of [100, 101]) filters.push([`$and nesting ${depth}`, nestedAnd(depth)]);
	for (const depth of [179, 180, 181, 182]) documents.push([`depth ${depth}`, nestedObject(depth)]);
	for (const depth of [179, 180, 181, 190, 195, 196, 197, 198]) {
		updates.push([`$set depth ${depth}`, { $set: { a: nestedObject(depth) } }]);
		updates.push([`$push depth ${depth}`, { $push: { a: nestedObject(depth) } }]);
	}
	for (const depth of [195, 196, 197, 198]) updates.push([`array filter depth ${depth}`, { $set: { 'a.$[e]': 1 } }, [{ e: nestedObject(depth) }]]);
	for (const depth of [180, 181]) seeds.push([`depth ${depth}`, { a: nestedObject(depth) }]);

	return [
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name, raw })),
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name, raw })),
		...projections.map(([name, raw]) => ({ grammar: 'projection' as const, name, raw })),
		...documents.map(([name, raw]) => ({ grammar: 'document' as const, name, raw })),
		...seeds.map(([name, raw]) => ({ grammar: 'seed' as const, name, raw })),
		...roundThree(bson),
		...roundFour(bson),
		...roundFive(),
		...roundSix(),
		...roundSeven(),
		...roundEight(),
		...roundNine(),
		...roundTen(),
		...roundEleven(bson)
	];
}

/** `{ a: { a: ... {} } }`, `depth` objects deep, the innermost empty; or a list, `[[...[]]]`, `depth` lists deep. */
function nestedEmpty(depth: number, list = false): unknown {
	let value: unknown = list ? [] : {};

	for (let level = 1; level < depth; level++) value = list ? [value] : { a: value };

	return value;
}

/** The words of three refusals: an exclusion beside an expression, a distance before `$near`, a geometry `$geoIntersects` doesn't take. */
function roundEight(): ProbeCase[] {
	return [
		{ grammar: 'update', name: 'pipeline $project exclusion beside a $literal', raw: [{ $project: { a: 0, b: { $literal: 'S' } } }] },
		{ grammar: 'update', name: 'pipeline $project exclusion beside an operator', raw: [{ $project: { a: 0, b: { $add: [1, 2] } } }] },
		{ grammar: 'update', name: 'pipeline $project exclusion beside a bare value', raw: [{ $project: { a: 0, b: 'S' } }] },
		{ grammar: 'projection', name: 'exclusion beside a $literal', raw: { a: 0, b: { $literal: 'S' } } },
		{ grammar: 'projection', name: 'exclusion beside an operator', raw: { a: 0, b: { $add: [1, 2] } } },
		{ grammar: 'projection', name: 'exclusion beside a bare value', raw: { a: 0, b: 'S' } },
		{ grammar: 'filter', name: '$eq before $near', raw: { pt: { $eq: 1, $near: [1, 2] } } },
		{ grammar: 'filter', name: '$geoIntersects $box of a string point', raw: { loc: { $geoIntersects: { $box: [[0, 0], ['S', 1]] } } } },
		{ grammar: 'filter', name: '$geoIntersects $box', raw: { loc: { $geoIntersects: { $box: [[0, 0], [1, 1]] } } } },
		{ grammar: 'filter', name: '$geoWithin of two shapes', raw: { pt: { $geoWithin: { $box: [[0, 0], [1, 1]], $center: [[0, 0], 1] } } } },
		{ grammar: 'update', name: 'pipeline $project exclusion beside $meta', raw: [{ $project: { a: 0, b: { $meta: 'textScore' } } }] },
		{ grammar: 'update', name: 'pipeline $project $meta before an exclusion', raw: [{ $project: ordered(['b', { $meta: 'textScore' }], ['a', 0]) }] },
		{ grammar: 'update', name: 'pipeline $project $meta alone', raw: [{ $project: { b: { $meta: 'textScore' } } }] }
	];
}

/**
 * An upsert's seed of `undefined`, which the driver sends as `null`, in each form `mongoSeed` reads, mixed with `null` too;
 * in a DBRef's `$id` and fields, which bson writes without it; and seeds compared as sent: `Map`s, and a `BSONRegExp`.
 * And a `$jsonSchema` `enum` holding a `Map`, which mongod reads as a document, its keys in any order.
 */
function roundEleven(bson: any): ProbeCase[] {
	const { BSONRegExp, DBRef, ObjectId } = bson;
	const id = new ObjectId('64b7f0000000000000000001');
	const ref = (fields?: object) => new DBRef('c', id, undefined, fields);
	const seeds: [string, unknown][] = [
		['undefined', { name: undefined }],
		['$eq undefined', { name: { $eq: undefined } }],
		['$in of undefined', { name: { $in: [undefined] } }],
		['$in of undefined and null', { name: { $in: [undefined, null] } }],
		['$in of undefined twice', { name: { $in: [undefined, undefined] } }],
		['$in of undefined and a string', { name: { $in: [undefined, 'x'] } }],
		['$all of undefined', { name: { $all: [undefined] } }],
		['$all of undefined and null', { name: { $all: [undefined, null] } }],
		['$and of undefined', { $and: [{ name: undefined }] }],
		['$and of undefined and null', { $and: [{ name: undefined }, { name: null }] }],
		['$or of undefined', { $or: [{ name: undefined }] }],
		['$or of undefined and null', { $or: [{ name: undefined }, { name: null }] }],
		['$or of undefined and a $in of null and undefined', { $or: [{ name: undefined }, { name: { $in: [null, undefined] } }] }],
		['$eq undefined beside a $in of null', { name: { $eq: undefined, $in: [null] } }],
		['a dotted path undefined', { 'a.b': undefined }],
		['undefined in an object', { a: { b: undefined } }],
		['$eq undefined in an object', { a: { $eq: { b: undefined, c: 1 } } }],
		['undefined in a list', { a: [undefined, 1] }],
		['$in of objects holding undefined and null', { a: { $in: [{ b: undefined }, { b: null }] } }],
		['$in of lists holding undefined and null', { a: { $in: [[undefined], [null]] } }],
		['$or of objects holding undefined and null', { $or: [{ a: { b: undefined } }, { a: { b: null } }] }],
		['$in of an object holding undefined and an empty one', { a: { $in: [{ b: undefined }, {}] } }],
		['$eq null beside a $in of undefined and null', { name: { $eq: null, $in: [undefined, null] } }],
		['$all of null beside a $in of undefined and null', { name: { $all: [null], $in: [undefined, null] } }],
		['$or of undefined and null beside a pin of its path', { $or: [{ name: undefined }, { name: null }], name: null }],
		['a $in of undefined and null beside a path below it', { 'a': { $in: [undefined, null] }, 'a.b': 1 }],
		['a DBRef field undefined', { a: ref({ x: undefined }) }],
		['$in of DBRefs, a field undefined and null', { a: { $in: [ref({ x: undefined }), ref({ x: null })] } }],
		['$or of DBRefs, a field undefined and null', { $or: [{ a: ref({ x: undefined }) }, { a: ref({ x: null }) }] }],
		['$in of DBRefs, a field undefined and none', { a: { $in: [ref({ x: undefined }), ref()] } }],
		['$in of DBRefs, a nested field undefined and none', { a: { $in: [ref({ x: { y: undefined } }), ref({ x: {} })] } }],
		['$in of DBRefs, a field holding a list of undefined and of null', { a: { $in: [ref({ x: [undefined] }), ref({ x: [null] })] } }],
		['$in of two equal Maps', { a: { $in: [new Map([['b', 1]]), new Map([['b', 1]])] } }],
		['$in of Maps holding undefined and null', { a: { $in: [new Map([['b', undefined]]), new Map([['b', null]])] } }],
		['$in of a Map holding undefined and an object holding null', { a: { $in: [new Map([['b', undefined]]), { b: null }] } }],
		// eslint-disable-next-line perfectionist/sort-maps -- The two orders are what is probed.
		['$in of Maps of one entries in two orders', { a: { $in: [new Map([['b', 1], ['c', 2]]), new Map([['c', 2], ['b', 1]])] } }],
		['a BSONRegExp', { a: new BSONRegExp('a', 'i') }],
		['$in of a BSONRegExp', { a: { $in: [new BSONRegExp('a', 'i')] } }],
		['$all of a BSONRegExp', { a: { $all: [new BSONRegExp('a', 'i')] } }],
		['$or of a BSONRegExp twice', { $or: [{ a: new BSONRegExp('a', 'i') }, { a: new BSONRegExp('a', 'i') }] }],
		['$in of DBRefs, an $id holding undefined and null', { a: { $in: [new DBRef('c', { k: undefined }), new DBRef('c', { k: null })] } }],
		['$in of DBRefs, an $id holding undefined and none', { a: { $in: [new DBRef('c', { k: undefined }), new DBRef('c', {})] } }]
	];
	const map = (...entries: [string, unknown][]) => new Map(entries);
	const enums: [string, unknown[]][] = [
		['a Map and an object of its entries in order', [map(['a', 1], ['b', 2]), { a: 1, b: 2 }]],
		['a Map and an object of its entries in another order', [map(['a', 1], ['b', 2]), ordered(['b', 2], ['a', 1])]],
		['two Maps of one entries in two orders', [map(['a', 1], ['b', 2]), map(['b', 2], ['a', 1])]],
		['objects holding Maps of one entries in two orders', [{ x: map(['a', 1], ['b', 2]) }, { x: map(['b', 2], ['a', 1]) }]],
		['Maps holding objects of one keys in two orders', [map(['x', { a: 1, b: 2 }]), map(['x', ordered(['b', 2], ['a', 1])])]],
		['a Map and an object of other values', [map(['a', 1]), { a: 2 }]]
	];

	return [
		...seeds.map(([name, raw]) => ({ grammar: 'seed' as const, name: `undefined sent as null: ${name}`, raw })),
		...enums.map(([name, values]) => ({ grammar: 'filter' as const, name: `$jsonSchema enum of ${name}`, raw: { $jsonSchema: { enum: values } } }))
	];
}

/** The pre-release probes: upsert depth through an empty $each and constants inside expressions. */
function roundFive(): ProbeCase[] {
	const upserts: [string, unknown][] = [];

	for (const count of [178, 179, 180, 181]) {
		upserts.push(
			[`$push an empty $each on a path of ${count} segments`, { $push: { [segments(count)]: { $each: [] } } }],
			[`$addToSet an empty $each on a path of ${count} segments`, { $addToSet: { [segments(count)]: { $each: [] } } }]
		);
	}
	for (const depth of [179, 180, 181]) {
		upserts.push(
			[`pipeline $replaceWith a $literal of depth ${depth}`, [{ $replaceWith: { $literal: nestedObject(depth) } }]],
			[`pipeline $replaceRoot a $literal of depth ${depth}`, [{ $replaceRoot: { newRoot: { $literal: nestedObject(depth) } } }]],
			[`pipeline $replaceWith a document of depth ${depth}`, [{ $replaceWith: nestedObject(depth) }]]
		);
	}
	for (const depth of [178, 179, 180]) {
		upserts.push(
			[`pipeline $set a $mergeObjects of depth ${depth}`, [{ $set: { a: { $mergeObjects: [nestedObject(depth), { b: 1 }] } } }]],
			[`pipeline $set a $literal of depth ${depth}`, [{ $set: { a: { $literal: nestedObject(depth) } } }]]
		);
	}

	return upserts.map(([name, raw]) => ({ grammar: 'upsert' as const, name, raw }));
}

/** The release round's probes: upsert depth by operator, DBRefs in expressions, $jsonSchema and $bits* widths. */
function roundFour(bson: any): ProbeCase[] {
	const { Decimal128, Double } = bson;
	const dbRef = () => ordered(['$ref', 'c'], ['$id', 1]);
	const filters: [string, unknown][] = [
		['$expr comparing a DBRef', { $expr: { $eq: ['$ref', dbRef()] } }],
		['$expr of a DBRef', { $expr: dbRef() }],
		['$jsonSchema multipleOf NaN', { $jsonSchema: { multipleOf: Number.NaN } }],
		['$jsonSchema enum objects in two key orders', { $jsonSchema: { enum: [{ a: 1, b: 2 }, ordered(['b', 2], ['a', 1])] } }],
		['$jsonSchema enum objects equal', { $jsonSchema: { enum: [{ a: 1 }, { a: 1 }] } }],
		['$jsonSchema dependencies duplicate names', { $jsonSchema: { dependencies: { a: ['b', 'b'] } } }],
		['$jsonSchema dependencies a number name', { $jsonSchema: { dependencies: { a: [1] } } }],
		['$jsonSchema encrypt beside type', { $jsonSchema: { properties: { a: { encrypt: {}, type: 'string' } } } }],
		['$jsonSchema minItems 2^31', { $jsonSchema: { minItems: 2 ** 31 } }],
		['$jsonSchema minItems 2^31 - 1', { $jsonSchema: { minItems: 2 ** 31 - 1 } }],
		['$jsonSchema maxLength 2^31', { $jsonSchema: { maxLength: 2 ** 31 } }],
		['$jsonSchema minItems 2^63', { $jsonSchema: { minItems: 2 ** 63 } }],
		['$jsonSchema minItems 1e300', { $jsonSchema: { minItems: 1e300 } }],
		['$jsonSchema minItems Decimal128 2^63', { $jsonSchema: { minItems: Decimal128.fromString('9223372036854775808') } }],
		['$jsonSchema patternProperties bad regex', { $jsonSchema: { patternProperties: { '(': {} } } }],
		['$bitsAllSet mask Decimal128 2^63', { a: { $bitsAllSet: Decimal128.fromString('9223372036854775808') } }],
		['$bitsAllSet mask Decimal128 2^63 - 1', { a: { $bitsAllSet: Decimal128.fromString('9223372036854775807') } }],
		['$bitsAllSet mask Double 2^63', { a: { $bitsAllSet: new Double(2 ** 63) } }],
		['$bitsAllSet mask 2^63 - 1024', { a: { $bitsAllSet: 2 ** 63 - 1024 } }]
	];
	const expressions: [string, unknown][] = [
		['$eq with a DBRef', { $eq: ['$a', dbRef()] }],
		['a DBRef in $mergeObjects', { $mergeObjects: [dbRef()] }],
		['a DBRef in a list', [dbRef()]]
	];
	const updates: [string, unknown, object[]?][] = [
		['pipeline $replaceWith a DBRef', [{ $replaceWith: dbRef() }]],
		['pipeline $replaceWith a document holding a DBRef', [{ $replaceWith: { a: dbRef() } }]],
		['pipeline $set a DBRef', [{ $set: { a: dbRef() } }]]
	];

	for (const count of [255, 256, 257]) updates.push([`$rename to a path of ${count} segments`, { $rename: { a: segments(count) } }]);

	const upserts: [string, unknown][] = [];

	for (const depth of [177, 178, 179, 180]) {
		upserts.push(
			[`$push depth ${depth}`, { $push: { a: nestedObject(depth) } }],
			[`$push $each depth ${depth}`, { $push: { a: { $each: [nestedObject(depth)] } } }],
			[`$addToSet depth ${depth}`, { $addToSet: { a: nestedObject(depth) } }],
			[`pipeline $set depth ${depth}`, [{ $set: { a: nestedObject(depth) } }]]
		);
	}
	for (const count of [178, 179, 180, 181, 182]) {
		upserts.push(
			[`$push a path of ${count} segments`, { $push: { [segments(count)]: 1 } }],
			[`$inc a path of ${count} segments`, { $inc: { [segments(count)]: 1 } }],
			[`$currentDate a path of ${count} segments`, { $currentDate: { [segments(count)]: true } }],
			[`pipeline $set a path of ${count} segments`, [{ $set: { [segments(count)]: 1 } }]]
		);
	}
	for (const count of [255, 256]) upserts.push([`$rename to a path of ${count} segments`, { $rename: { a: segments(count) } }]);

	return [
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name, raw })),
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name, raw })),
		...upserts.map(([name, raw]) => ({ grammar: 'upsert' as const, name, raw }))
	];
}

/** What a `$project` stage of `_id: 0` and a `$meta` keeps of a row, as mongod runs it. */
function roundNine(): ProbeCase[] {
	const meta = { $meta: 'textScore' };

	return [
		{ grammar: 'applied', name: '$project _id: 0 then $meta', raw: [{ $project: ordered(['_id', 0], ['m', meta]) }] },
		{ grammar: 'applied', name: '$project $meta then _id: 0', raw: [{ $project: ordered(['m', meta], ['_id', 0]) }] },
		{ grammar: 'applied', name: '$project _id: 0, $meta and an exclusion', raw: [{ $project: ordered(['_id', 0], ['m', meta], ['a', 0]) }] },
		{ grammar: 'applied', name: '$project $meta and an exclusion', raw: [{ $project: ordered(['m', meta], ['a', 0]) }] },
		{ grammar: 'applied', name: '$project _id: 0 alone', raw: [{ $project: { _id: 0 } }] },
		{ grammar: 'applied', name: '$project $meta alone', raw: [{ $project: { m: meta } }] }
	];
}

/** Array filters: `$jsonSchema` in one, and a `null` one. */
function roundSeven(): ProbeCase[] {
	const updates: [string, unknown, object[]][] = [
		['$jsonSchema in an array filter', { $set: { 'a.$[e]': 1 } }, [{ $jsonSchema: {}, e: 1 }]],
		['a null array filter beside a used one', { $set: { 'a.$[e]': 1 } }, [{ e: 1 }, null as unknown as object]],
		['a null array filter, no identifier used', { $set: { a: 1 } }, [null as unknown as object]],
		['only a null array filter, an identifier used', { $set: { 'a.$[e]': 1 } }, [null as unknown as object]],
		['two null array filters', { $set: { a: 1 } }, [null as unknown as object, null as unknown as object]],
		['a pipeline with a null array filter', [{ $set: { a: 1 } }], [null as unknown as object]],
		['an undefined array filter beside a used one', { $set: { 'a.$[e]': 1 } }, [undefined as unknown as object, { e: 1 }]]
	];

	return updates.map(([name, raw, arrayFilters]) => ({ arrayFilters, grammar: 'update' as const, name, raw }));
}

/** The last probes: pipelines dropping a deep constant, and empty objects and lists at the 180-level limit. */
function roundSix(): ProbeCase[] {
	const upserts: [string, unknown][] = [
		['pipeline $set then $unset of depth 181', [{ $set: { a: nestedObject(181) } }, { $unset: 'a' }]],
		['pipeline $set then $set over it of depth 181', [{ $set: { a: nestedObject(181) } }, { $set: { a: 1 } }]],
		['pipeline $set then $project away of depth 181', [{ $set: { a: nestedObject(181), b: 1 } }, { $project: { b: 1 } }]],
		['pipeline $replaceWith then $replaceWith of depth 181', [{ $replaceWith: { $literal: nestedObject(181) } }, { $replaceWith: { b: 1 } }]],
		['pipeline $mergeObjects with a later arm over it of depth 181', [{ $set: { a: { $mergeObjects: [nestedObject(181), { a: 1 }] } } }]]
	];
	const documents: [string, unknown][] = [];
	const seeds: [string, unknown][] = [];

	for (const depth of [180, 181, 182]) {
		documents.push([`an empty object at depth ${depth}`, { a: nestedEmpty(depth - 1) }], [`an empty list at depth ${depth}`, { a: nestedEmpty(depth - 1, true) }]);
		seeds.push([`an empty object at depth ${depth}`, { a: nestedEmpty(depth - 1) }], [`an empty list at depth ${depth}`, { a: nestedEmpty(depth - 1, true) }]);
		upserts.push(
			[`$set an empty object at depth ${depth}`, { $set: { a: nestedEmpty(depth - 1) } }],
			[`$set an empty list at depth ${depth}`, { $set: { a: nestedEmpty(depth - 1, true) } }],
			[`$setOnInsert an empty object at depth ${depth}`, { $setOnInsert: { a: nestedEmpty(depth - 1) } }],
			[`$addToSet an empty object at depth ${depth}`, { $addToSet: { a: nestedEmpty(depth - 2) } }],
			[`$set {} on a path of ${depth - 1} segments`, { $set: { [segments(depth - 1)]: {} } }],
			[`$set [] on a path of ${depth - 1} segments`, { $set: { [segments(depth - 1)]: [] } }],
			[`$addToSet {} on a path of ${depth - 2} segments`, { $addToSet: { [segments(depth - 2)]: {} } }]
		);
	}

	return [
		...documents.map(([name, raw]) => ({ grammar: 'document' as const, name, raw })),
		...seeds.map(([name, raw]) => ({ grammar: 'seed' as const, name, raw })),
		...upserts.map(([name, raw]) => ({ grammar: 'upsert' as const, name, raw }))
	];
}

/** arrayFilters that is no list (mongod: TypeMismatch, before the statement's operators), or `null` (read as none). */
function roundTen(): ProbeCase[] {
	const updates: [string, unknown, unknown][] = [
		['arrayFilters an object', { $set: { 'a.$[e]': 1 } }, { e: 1 }],
		['arrayFilters an empty object', { $set: { a: 1 } }, {}],
		['arrayFilters an object holding an index and a length', { $set: { 'a.$[e]': 1 } }, { 0: { e: 1 }, length: 1 }],
		['arrayFilters a string', { $set: { a: 1 } }, 'e'],
		['arrayFilters a number', { $set: { a: 1 } }, 1],
		['arrayFilters a boolean', { $set: { a: 1 } }, true],
		['arrayFilters an object, a pipeline', [{ $set: { a: 1 } }], { e: 1 }],
		['arrayFilters an object, an unknown operator', { $foo: { a: 1 } }, { e: 1 }],
		['arrayFilters an object, the statement a number', 5, { e: 1 }],
		['arrayFilters null', { $set: { a: 1 } }, null],
		['arrayFilters null, an identifier used', { $set: { 'a.$[e]': 1 } }, null]
	];

	return updates.map(([name, raw, arrayFilters]) => ({ arrayFilters: arrayFilters as object[], grammar: 'update' as const, name, raw }));
}

/** The last round's probes: patterns, languages, DBRefs, depths and operands. */
function roundThree(bson: any): ProbeCase[] {
	const { Long } = bson;
	const filters: [string, unknown][] = [
		['$regex (?#() comment', { a: { $regex: '(?#()a' } }],
		['$regex \\Q(\\E quote', { a: { $regex: '\\Q(\\E' } }],
		['$regex extended-mode comment', { a: { $options: 'x', $regex: 'a # (' } }],
		['$regex lone )', { a: { $regex: 'a)' } }],
		['$regex trailing backslash', { a: { $regex: '\\' } }],
		['$text $language English', { $text: { $language: 'English', $search: 'x' } }],
		['$text $language EN', { $text: { $language: 'EN', $search: 'x' } }],
		['$text $language empty', { $text: { $language: '', $search: 'x' } }],
		['$not of a DBRef', { r: { $not: ordered(['$ref', 'c'], ['$id', 1]) } }],
		['$bitsAllSet position 2^31', { a: { $bitsAllSet: [2 ** 31] } }],
		['$bitsAllSet position 2^31 - 1', { a: { $bitsAllSet: [2 ** 31 - 1] } }],
		['$bitsAllSet mask 2^63', { a: { $bitsAllSet: 2 ** 63 } }],
		['$bitsAllSet mask 2^62', { a: { $bitsAllSet: 2 ** 62 } }],
		['$bitsAllSet mask Long max', { a: { $bitsAllSet: Long.fromString('9223372036854775807') } }],
		['$near Point without coordinates', { loc: { $near: { $geometry: { type: 'Point' } } } }],
		['$geoWithin $geometry without coordinates', { loc: { $geoWithin: { $geometry: { type: 'Polygon' } } } }],
		['$geoIntersects Point without coordinates', { loc: { $geoIntersects: { $geometry: { type: 'Point' } } } }],
		['$jsonSchema required empty', { $jsonSchema: { required: [] } }],
		['$jsonSchema required duplicates', { $jsonSchema: { required: ['a', 'a'] } }],
		['$jsonSchema bsonType empty list', { $jsonSchema: { bsonType: [] } }],
		['$jsonSchema type empty list', { $jsonSchema: { type: [] } }],
		['$jsonSchema type duplicates', { $jsonSchema: { type: ['string', 'string'] } }],
		['$jsonSchema bsonType and type', { $jsonSchema: { bsonType: 'string', type: 'string' } }],
		['$jsonSchema exclusiveMinimum alone', { $jsonSchema: { exclusiveMinimum: true } }],
		['$jsonSchema exclusiveMaximum alone', { $jsonSchema: { exclusiveMaximum: true } }],
		['$jsonSchema maxItems 1.5', { $jsonSchema: { maxItems: 1.5 } }],
		['$jsonSchema multipleOf 0', { $jsonSchema: { multipleOf: 0 } }],
		['$jsonSchema multipleOf -1', { $jsonSchema: { multipleOf: -1 } }],
		['$jsonSchema properties of a number', { $jsonSchema: { properties: { a: 1 } } }],
		['$jsonSchema patternProperties of a number', { $jsonSchema: { patternProperties: { a: 1 } } }],
		['$jsonSchema dependencies of a number', { $jsonSchema: { dependencies: { a: 1 } } }],
		['$jsonSchema dependencies of an empty list', { $jsonSchema: { dependencies: { a: [] } } }],
		['$jsonSchema items of a number', { $jsonSchema: { items: [1] } }],
		['$jsonSchema enum duplicates', { $jsonSchema: { enum: [1, 1] } }],
		['$jsonSchema additionalItems without items', { $jsonSchema: { additionalItems: false } }],
		['$jsonSchema allOf of a number', { $jsonSchema: { allOf: [1] } }],
		['$jsonSchema encrypt a number', { $jsonSchema: { properties: { a: { encrypt: 1 } } } }],
		['$jsonSchema encrypt with bsonType beside', { $jsonSchema: { properties: { a: { bsonType: 'string', encrypt: {} } } } }],
		['$jsonSchema title a number', { $jsonSchema: { title: 1 } }],
		['$jsonSchema description a number', { $jsonSchema: { description: 1 } }],
		['$jsonSchema pattern a number', { $jsonSchema: { pattern: 1 } }]
	];
	const expressions: [string, unknown][] = [
		['a DBRef', ordered(['$ref', 'c'], ['$id', 1])],
		['a DBRef with $db', ordered(['$ref', 'c'], ['$id', 1], ['$db', 'd'])],
		['a DBRef in a document', { r: ordered(['$ref', 'c'], ['$id', 1]) }]
	];
	const updates: [string, unknown, object[]?][] = [
		['$where in an array filter', { $set: { 'a.$[e]': 1 } }, [{ $where: 'true', e: 1 }]],
		['$text in an array filter beside e', { $set: { 'a.$[e]': 1 } }, [{ $text: { $search: 'x' }, e: 1 }]],
		['$push $sort by .a', { $push: { a: { $each: [1], $sort: { '.a': 1 } } } }],
		['$push $sort by a space', { $push: { a: { $each: [1], $sort: { ' ': 1 } } } }]
	];

	for (const count of [254, 255, 256, 257]) updates.push([`$set a path of ${count} segments`, { $set: { [segments(count)]: 1 } }]);

	const upserts: [string, unknown][] = [];

	for (const depth of [178, 179, 180, 181, 196]) upserts.push([`$set depth ${depth}`, { $set: { a: nestedObject(depth) } }]);
	for (const count of [179, 180, 181]) upserts.push([`$set a path of ${count} segments`, { $set: { [segments(count)]: 1 } }]);

	return [
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name, raw })),
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name, raw })),
		...upserts.map(([name, raw]) => ({ grammar: 'upsert' as const, name, raw }))
	];
}
