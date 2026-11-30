/**
 * The 2.1.1 probes: `$`-prefixed and unsafe keys (`__proto__`, `constructor`, `prototype`) inside values, at every
 * position a clause holds a value, and the positions where such a key is a field, a path or an operand's shape.
 */
import type { ProbeCase } from './cases.js';

import { ordered } from './cases.js';

const proto = () => JSON.parse('{"__proto__": {"x": 1}}') as object;

export function valueKeyProbes(): ProbeCase[] {
	const typeData = () => ({ $budget: '50000', constructor: 'Acme' });
	const stored: [string, unknown][] = [
		['$set a $-prefixed key', { $set: { a: { $b: 1 } } }],
		['$set a $-prefixed key deep in lists', { $set: { a: [[{ x: { $b: 1 } }]] } }],
		['$set user data', { $set: { typeData: typeData() } }],
		['$set constructor and prototype keys', { $set: { a: { constructor: 1, prototype: { $c: 1 } } } }],
		['$set a __proto__ key', { $set: { a: proto() } }],
		['$set a DBRef with a $ key of its own', { $set: { a: ordered(['$ref', 'c'], ['$id', 1], ['$x', 1]) } }],
		['$set $id alone', { $set: { a: { $id: 1 } } }],
		['$set keys $ and $[]', { $set: { a: { '$': 1, '$[]': 2 } } }],
		['$set an operator-named key', { $set: { a: { $gt: 1, $where: 'x' } } }],
		['$set a nested _id holding a $ key', { $set: { a: { _id: { $b: 1 } } } }],
		['$setOnInsert a $-prefixed key', { $setOnInsert: { a: { $b: 1 } } }],
		['$setOnInsert a constructor key', { $setOnInsert: { a: { constructor: 1 } } }],
		['$push a $-prefixed key', { $push: { a: { $b: 1 } } }],
		['$push a __proto__ key', { $push: { a: proto() } }],
		['$push $each of a $-prefixed key', { $push: { a: { $each: [{ $b: 1 }] } } }],
		['$push $each of a value holding $each', { $push: { a: { $each: [{ $each: [1] }] } } }],
		['$addToSet a $-prefixed key', { $addToSet: { a: { $b: 1 } } }],
		['$addToSet $each of a prototype key', { $addToSet: { a: { $each: [{ prototype: 1 }] } } }],
		['$max a $-prefixed key', { $max: { a: { $b: 1 } } }],
		['$min a constructor key', { $min: { a: { constructor: 1 } } }]
	];
	const updates: [string, unknown, (readonly object[])?][] = [
		...stored,
		['$unset a value of $ keys', { $unset: { a: { $b: 1, constructor: 1 } } }],
		['$pullAll a $-prefixed key', { $pullAll: { a: [{ $b: 1 }, proto()] } }],
		['$pull a list of a $-prefixed key', { $pull: { a: [{ $b: 1 }] } }],
		['$pull $eq a $-prefixed key', { $pull: { a: { $eq: { $b: 1 } } } }],
		['$pull $in a constructor key', { $pull: { a: { $in: [{ constructor: 1 }] } } }],
		['$pull $in led by a $ key', { $pull: { a: { $in: [{ $b: 1 }] } } }],
		['$pull of a constructor field', { $pull: { a: { constructor: 1 } } }],
		['$set a path through a $ segment', { $set: { 'a.$b': 1 } }],
		['$set a path through constructor', { $set: { 'a.constructor': 1 } }],
		['array filter $eq a $-prefixed key', { $set: { 'a.$[e].x': 1 } }, [{ 'e.m': { $eq: { $b: 1, constructor: 1 } } }]],
		['pipeline $set $literal of unsafe keys', [{ $set: { a: { $literal: { constructor: 1, prototype: 1 } } } }]],
		['pipeline $set $literal of a __proto__ key', [{ $set: { a: { $literal: proto() } } }]],
		['pipeline $replaceWith $literal of a $ field', [{ $replaceWith: { $literal: { $b: 1 } } }]],
		['pipeline $set a computed constructor field', [{ $set: { a: { constructor: 1 } } }]],
		['pipeline $replaceWith a constructor field', [{ $replaceWith: { constructor: 1 } }]]
	];
	const upserts: [string, unknown][] = [
		...stored,
		['$set _id holding a $ key', { $set: { _id: { $b: 1 } } }],
		['$set _id.x holding a $ key', { $set: { '_id.x': [{ $b: 1 }] } }],
		['$setOnInsert _id holding a $ key', { $setOnInsert: { _id: { x: { $b: 1 } } } }],
		['$set _id holding a constructor key', { $set: { _id: { constructor: 1 } } }],
		['$set _id a DBRef', { $set: { _id: ordered(['$ref', 'c'], ['$id', 1]) } }]
	];
	const documents: [string, unknown][] = [
		['a $-prefixed key below a field', { a: { $b: 1 }, x: 0 }],
		['user data', { typeData: typeData() }],
		['a __proto__ key below a field', { a: proto() }],
		['constructor and prototype keys below a field', { a: { constructor: 1, prototype: [{ $c: 1 }] } }],
		['a DBRef with a $ key of its own', { a: ordered(['$ref', 'c'], ['$id', 1], ['$x', 1]) }],
		['a $ref alone', { a: { $ref: 'c' } }],
		['a nested _id holding a $ key', { a: { _id: { $b: 1 } } }],
		['a $-prefixed field', ordered(['x', 0], ['$b', 1])],
		['a constructor field', { constructor: 1, x: 0 }],
		['a __proto__ field', JSON.parse('{"x": 0, "__proto__": {"x": 1}}')],
		['_id holding a $ key', { _id: { $b: 1 } }],
		['_id holding a $ key deeper', { _id: { x: [{ $b: 1 }] } }],
		['_id holding a constructor key', { _id: { constructor: 1 } }],
		['_id a DBRef', { _id: ordered(['$ref', 'c'], ['$id', 1]) }]
	];
	const filters: [string, unknown][] = [
		['$eq of a constructor key', { a: { $eq: { constructor: 'x' } } }],
		['$eq of a __proto__ key', { a: { $eq: proto() } }],
		['$eq of a $-prefixed key', { a: { $eq: { $b: 1 } } }],
		['$eq of an operator-named key', { a: { $eq: { $elemMatch: {}, $regex: 'a' } } }],
		['$eq of a DBRef with a $ key of its own', { a: { $eq: ordered(['$ref', 'c'], ['$id', 1], ['$x', 1]) } }],
		['$ne of a $-prefixed key', { a: { $ne: { $b: 1 } } }],
		['$gt of a $-prefixed key', { a: { $gt: { $b: 0 } } }],
		['$lte of a prototype key', { a: { $lte: { prototype: 'x' } } }],
		['$in of a constructor key', { a: { $in: [{ constructor: 1 }, proto()] } }],
		['$in of a $ key not first', { a: { $in: [ordered(['x', 1], ['$b', 1])] } }],
		['$in of a $ key nested', { a: { $in: [{ x: { $b: 1 } }, [{ $b: 1 }]] } }],
		['$in of a DBRef with a $ key of its own', { a: { $in: [ordered(['$ref', 'c'], ['$id', 1], ['$x', 1])] } }],
		['$in of a DBRef led by $id', { a: { $in: [ordered(['$id', 1], ['$ref', 'c'])] } }],
		['$in led by a $ key', { a: { $in: [{ $b: 1 }] } }],
		['$in led by $regex', { a: { $in: [{ $regex: 'a' }] } }],
		['$nin led by a $ key', { a: { $nin: [1, { $b: 1 }] } }],
		['$nin of a $ key not first', { a: { $nin: [ordered(['x', 1], ['$b', 1])] } }],
		['$all of a $-prefixed key', { a: { $all: [{ $b: 1 }, { $c: 1, $d: 1 }] } }],
		['$all of a constructor key', { a: { $all: [{ constructor: 1 }] } }],
		['$all of $elemMatch beside a field', { a: { $all: [ordered(['$elemMatch', { b: 1 }], ['x', 1])] } }],
		['$all of $elemMatch after a field', { a: { $all: [ordered(['x', 1], ['$elemMatch', { b: 1 }])] } }],
		['$all of a $ key then $elemMatch', { a: { $all: [{ $b: 1 }, { $elemMatch: { b: 1 } }] } }],
		['a document compared whole holding a constructor key', { a: { constructor: 'x' } }],
		['a document compared whole holding a __proto__ key', { a: proto() }],
		['a document compared whole holding a $ key below', { a: { x: { $b: 1 } } }],
		['a list compared whole holding a $ key', { a: [{ $b: 1 }, { b: 1 }] }],
		['a document compared whole led by a $ key', { a: { $b: 1 } }],
		['a document compared whole with a $ key after a field', { a: ordered(['x', 1], ['$b', 1]) }],
		['$elemMatch of a constructor field', { a: { $elemMatch: { constructor: 1 } } }],
		['$elemMatch of $eq a $-prefixed key', { a: { $elemMatch: { $eq: { $b: 1 } } } }],
		['$elemMatch of a document compared whole holding a $ key', { a: { $elemMatch: { b: { c: { $b: 1 } } } } }],
		['$not of $eq a $-prefixed key', { a: { $not: { $eq: { $b: 1 } } } }],
		['$comment of a $-prefixed key', { $comment: { $x: 1, constructor: 1 } }],
		['$comment of a __proto__ key', { $comment: proto() }],
		['$exists of a $-prefixed key', { a: { $exists: { $x: 1 } } }],
		['$exists of a constructor key', { a: { $exists: { constructor: 1 } } }],
		['$expr $literal of unsafe keys', { $expr: { $eq: ['$a', { $literal: { $b: 1, constructor: 'x' } }] } }],
		['$geoWithin $geometry holding a constructor key', { pt: { $geoWithin: { $geometry: ordered(['type', 'Polygon'], ['coordinates', [[[0, 0], [0, 3], [3, 3], [0, 0]]]], ['constructor', 1]) } } }],
		['$near a legacy point holding a constructor key', { pt: { $near: { constructor: 1, y: 2 } } }]
	];
	const seeds: [string, unknown][] = [
		['$eq of a $-prefixed key', { m: { $eq: { $b: 1 } } }],
		['$eq of a constructor key', { m: { $eq: { constructor: 1 } } }],
		['a document holding a __proto__ key', { m: proto() }],
		['a document holding a $ key below', { m: { x: { $b: 1 } } }],
		['$all of a $-prefixed key', { m: { $all: [{ $b: 1 }] } }]
	];
	const expressions: [string, unknown][] = [
		['$literal of a $-prefixed key', { $literal: { $b: 1 } }],
		['$literal of unsafe keys', { $literal: { constructor: 1, prototype: 1 } }],
		['$literal of a __proto__ key', { $literal: proto() }]
	];

	return [
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name: `keys in values: ${name}`, raw })),
		...upserts.map(([name, raw]) => ({ grammar: 'upsert' as const, name: `keys in values: ${name}`, raw })),
		...documents.map(([name, raw]) => ({ grammar: 'document' as const, name: `keys in values: ${name}`, raw })),
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name: `keys in values: ${name}`, raw })),
		...seeds.map(([name, raw]) => ({ grammar: 'seed' as const, name: `keys in values: ${name}`, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name: `keys in values: ${name}`, raw }))
	];
}
