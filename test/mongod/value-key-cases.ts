/**
 * The 2.2.0 probes: `$`-prefixed and unsafe keys (`__proto__`, `constructor`, `prototype`) inside values, at every
 * position a clause holds a value, and the positions where such a key is a field, a path or an operand's shape.
 */
import * as fc from 'fast-check';

import type { ProbeCase } from './cases.js';

import { arbKeyedValue } from '../../src/testing/index.js';
import { ordered } from './cases.js';

const proto = () => JSON.parse('{"__proto__": {"x": 1}}') as object;

/** Values drawn from `arbKeyedValue` at each place a clause holds one, a fixed sample each, sent as mongod reads them. */
export async function sampledValueKeyProbes(): Promise<ProbeCase[]> {
	const stored: Record<string, (value: unknown) => unknown> = {
		'$addToSet': value => ({ $addToSet: { a: value } }),
		'$addToSet $each': value => ({ $addToSet: { a: { $each: [value] } } }),
		'$max': value => ({ $max: { a: value } }),
		'$push': value => ({ $push: { a: value } }),
		'$push $each': value => ({ $push: { a: { $each: [value] } } }),
		'$set': value => ({ $set: { a: value } }),
		'$setOnInsert': value => ({ $setOnInsert: { a: value } }),
		'pipeline $literal': value => [{ $set: { a: { $literal: value } } }]
	};
	const read: Record<string, (value: unknown) => unknown> = {
		'$pull $eq': value => ({ $pull: { a: { $eq: value } } }),
		'$pullAll': value => ({ $pullAll: { a: [value] } }),
		'$unset': value => ({ $unset: { a: value } })
	};
	const filters: Record<string, (value: unknown) => unknown> = {
		'$all': value => ({ a: { $all: [value] } }),
		'$comment': value => ({ $comment: value }),
		'$elemMatch field': value => ({ a: { $elemMatch: { b: value } } }),
		'$eq': value => ({ a: { $eq: value } }),
		'$exists': value => ({ a: { $exists: value } }),
		'$gt': value => ({ a: { $gt: value } }),
		'$in': value => ({ a: { $in: [value] } }),
		'$ne': value => ({ a: { $ne: value } }),
		'$nin': value => ({ a: { $nin: [value] } }),
		'a value compared whole': value => ({ a: value })
	};
	const seeds: Record<string, (value: unknown) => unknown> = { '$eq': value => ({ a: { $eq: value } }), 'a value compared whole': value => ({ a: value }) };
	const probes: ProbeCase[] = [];
	const sample = async (grammar: ProbeCase['grammar'], builders: Record<string, (value: unknown) => unknown>, seed: number) => {
		for (const [index, [name, build]] of Object.entries(builders).entries()) {
			for (const [run, value] of (await fc.sample(arbKeyedValue, { numRuns: 12, seed: seed + index })).entries()) {
				probes.push({ grammar, name: `keys in values, drawn: ${name} ${run}`, raw: build(value) } as ProbeCase);
			}
		}
	};

	await sample('update', { ...stored, ...read }, 2_211);
	await sample('upsert', stored, 2_211);
	await sample('filter', filters, 3_211);
	await sample('seed', seeds, 3_211);
	await sample('document', { 'a document': value => ({ a: value }) }, 4_211);

	return probes;
}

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
		['pipeline $replaceWith a constructor field', [{ $replaceWith: { constructor: 1 } }]],
		['$addToSet a value holding $each after a field', { $addToSet: { a: ordered(['x', 1], ['$each', [5]]) } }],
		['$addToSet $each before a field', { $addToSet: { a: ordered(['$each', [5]], ['x', 1]) } }],
		['$push a value holding $each after a field', { $push: { a: ordered(['x', 1], ['$each', [5]]) } }],
		['array filters refused before a path identifier', { $set: { 'a.$[Bad]': 1 } }, [{ 'e.x': { $foo: 1 } }]],
		['array filters refused before an unknown modifier', { $foo: { a: 1 } }, [{ 'e.x': 1 }, { 'e.y': 1 }]],
		['array filters refused before a mixed update', { $set: { 'a.$[e]': 1 }, b: 1 }, [{ 'E.x': 1 }]],
		['array filters refused before an unsafe path', { $set: { 'a.$[e].constructor': 1 } }, [{ 'e.x': 1, 'f.x': 1 }]]
	];
	const upserts: [string, unknown][] = [
		...stored,
		['$set _id holding a $ key', { $set: { _id: { $b: 1 } } }],
		['$set _id.x holding a $ key', { $set: { '_id.x': [{ $b: 1 }] } }],
		['$setOnInsert _id holding a $ key', { $setOnInsert: { _id: { x: { $b: 1 } } } }],
		['$set _id holding a constructor key', { $set: { _id: { constructor: 1 } } }],
		['$set _id a DBRef', { $set: { _id: ordered(['$ref', 'c'], ['$id', 1]) } }],
		['$set _id a DBRef led by $id', { $set: { _id: ordered(['$id', 1], ['$ref', 'c']) } }],
		['$set _id a DBRef of a number $ref', { $set: { _id: ordered(['$ref', 1], ['$id', 1]) } }],
		['$set _id a DBRef of a number $db', { $set: { _id: ordered(['$ref', 'c'], ['$id', 1], ['$db', 5]) } }],
		['$set _id a DBRef with $db', { $set: { _id: ordered(['$ref', 'c'], ['$id', 1], ['$db', 'd']) } }],
		['$set _id a DBRef whose $id holds a $ key', { $set: { _id: ordered(['$ref', 'c'], ['$id', { $x: 1 }]) } }],
		['pipeline $replaceWith $literal of _id holding a $ key', [{ $replaceWith: { $literal: { _id: { $x: 1 }, v: 1 } } }]],
		['pipeline $set _id $literal holding a $ key', [{ $set: { _id: { $literal: { $x: 1 } } } }]],
		['pipeline $replaceWith $literal of a constructor field', [{ $replaceWith: { $literal: { constructor: 1, v: 1 } } }]],
		['pipeline $replaceRoot $mergeObjects of a $ field', [{ $replaceRoot: { newRoot: { $mergeObjects: [{ $literal: { $x: 1 } }, '$$ROOT'] } } }]],
		['pipeline $replaceWith $literal holding keys below its fields', [{ $replaceWith: { $literal: { a: { $x: 1, constructor: 1 }, v: 1 } } }]]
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
		['_id a DBRef', { _id: ordered(['$ref', 'c'], ['$id', 1]) }],
		['_id a DBRef led by $id', { _id: ordered(['$id', 1], ['$ref', 'c']) }],
		['_id a DBRef of a number $ref', { _id: ordered(['$ref', 1], ['$id', 1]) }],
		['_id a DBRef of a number $db', { _id: ordered(['$ref', 'c'], ['$id', 1], ['$db', 5]) }],
		['_id a DBRef whose $id holds a $ key', { _id: ordered(['$ref', 'c'], ['$id', { $x: 1 }]) }],
		['_id holding a DBRef led by $id', { _id: { a: ordered(['$id', 1], ['$ref', 'c']) } }]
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
		['$near a legacy point holding a constructor key', { pt: { $near: { constructor: 1, y: 2 } } }],
		...['$all', '$bitsAllClear', '$bitsAllSet', '$bitsAnyClear', '$bitsAnySet', '$eq', '$exists', '$geoIntersects', '$geoNear', '$geoWithin', '$gt', '$gte', '$in', '$lt', '$lte', '$mod', '$ne', '$near', '$nearSphere', '$nin', '$options', '$regex', '$size', '$type', '$within', '$_internalExprEq', '$not', '$maxDistance', '$minDistance', '$jsonSchema', '$text', '$where', '$expr', '$comment', '$and'].flatMap((op): [string, unknown][] => [
			[`$all of an element led by ${op}`, { a: { $all: [{ [op]: 1 }] } }],
			[`$all of a value then an element led by ${op} beside a field`, { a: { $all: [1, ordered([op, 1], ['x', 1])] } }]
		]),
		['$all of a value led by a field before $gte', { a: { $all: [ordered(['x', 1], ['$gte', 1])] } }],
		['$all of a value then $elemMatch beside a field', { a: { $all: [1, ordered(['$elemMatch', { b: 1 }], ['x', 1])] } }],
		['a DBRef with a $ key of its own compared whole', { a: ordered(['$ref', 'c'], ['$id', 1], ['$foo', 1]) }],
		['a DBRef with a $ key first compared whole', { a: ordered(['$foo', 1], ['$ref', 'c'], ['$id', 1]) }],
		['a DBRef with a field compared whole', { a: ordered(['$ref', 'c'], ['$id', 1], ['x', 1]) }],
		['$not of a DBRef with a $ key of its own', { a: { $not: ordered(['$ref', 'c'], ['$id', 1], ['$foo', 1]) } }],
		['a $ref with a field compared whole', { a: ordered(['$ref', 'c'], ['x', 1]) }]
	];
	const seeds: [string, unknown][] = [
		['$eq of a $-prefixed key', { m: { $eq: { $b: 1 } } }],
		['$eq of a constructor key', { m: { $eq: { constructor: 1 } } }],
		['a document holding a __proto__ key', { m: proto() }],
		['a document holding a $ key below', { m: { x: { $b: 1 } } }],
		['$all of a $-prefixed key', { m: { $all: [{ $b: 1 }] } }],
		['_id $eq holding a $ key', { _id: { $eq: { $x: 1 } } }],
		['_id.k $eq holding a $ key', { '_id.k': { $eq: { $x: 1 } } }],
		['_id compared whole holding a $ key below', { _id: { k: { $x: 1 } } }],
		['_id a DBRef led by $id', { _id: ordered(['$id', 1], ['$ref', 'c']) }],
		['a DBRef with a $ key of its own compared whole', { m: ordered(['$ref', 'c'], ['$id', 1], ['$foo', 1]) }]
	];
	const expressions: [string, unknown][] = [
		['$literal of a $-prefixed key', { $literal: { $b: 1 } }],
		['$literal of unsafe keys', { $literal: { constructor: 1, prototype: 1 } }],
		['$literal of a __proto__ key', { $literal: proto() }]
	];

	// Where a DBRef's keys may sit in a row's _id, as mongod checks them on insert, update and seed.
	const idRefs: [string, Record<string, unknown>][] = [
		['x,$ref,$id', ordered(['x', 1], ['$ref', 'c'], ['$id', 1])], ['$ref,x,$id', ordered(['$ref', 'c'], ['x', 1], ['$id', 1])],
		['$ref,$id,x', ordered(['$ref', 'c'], ['$id', 1], ['x', 1])], ['$ref,$id,x,$db', ordered(['$ref', 'c'], ['$id', 1], ['x', 1], ['$db', 'd'])],
		['$ref,$id,$db,x', ordered(['$ref', 'c'], ['$id', 1], ['$db', 'd'], ['x', 1])], ['x,$ref,$id,$db', ordered(['x', 1], ['$ref', 'c'], ['$id', 1], ['$db', 'd'])],
		['$ref', ordered(['$ref', 'c'])], ['$ref,$db', ordered(['$ref', 'c'], ['$db', 'd'])], ['$id', ordered(['$id', 1])], ['$ref,$id,$y', ordered(['$ref', 'c'], ['$id', 1], ['$y', 1])],
		['$ref,$id,x,$y', ordered(['$ref', 'c'], ['$id', 1], ['x', 1], ['$y', 1])], ['$db,$ref,$id', ordered(['$db', 'd'], ['$ref', 'c'], ['$id', 1])],
		['x,$ref', ordered(['x', 1], ['$ref', 'c'])], ['$ref,$id holding $x,x', ordered(['$ref', 'c'], ['$id', { $x: 1 }], ['x', 1])],
		['$ref,$id,x holding $y', ordered(['$ref', 'c'], ['$id', 1], ['x', { $y: 1 }])], ['$ref of a number,$id', ordered(['$ref', 1], ['$id', 1])],
		['$ref,$id,$db of a number', ordered(['$ref', 'c'], ['$id', 1], ['$db', 5])]
	];

	for (const [name, id] of idRefs) {
		documents.push([`_id of DBRef keys ${name}`, { _id: id }]);
		documents.push([`_id holding DBRef keys ${name}`, { _id: { a: id } }]);
		upserts.push([`$set _id of DBRef keys ${name}`, { $set: { _id: id } }], [`pipeline $set _id $literal of DBRef keys ${name}`, [{ $set: { _id: { $literal: id } } }]]);
		seeds.push([`_id of DBRef keys ${name}`, { _id: id }]);
	}

	// An element filter holding a DBRef's keys: each a field of the element, as mongod reads it.
	const elementRefs: [string, Record<string, unknown>][] = [
		['$ref', ordered(['$ref', 'c'])], ['$id', ordered(['$id', 1])], ['$db', ordered(['$db', 'd'])], ['$ref,x', ordered(['$ref', 'c'], ['x', 1])],
		['$ref,$id', ordered(['$ref', 'c'], ['$id', 1])], ['$id,$ref', ordered(['$id', 1], ['$ref', 'c'])], ['$ref,$id,x', ordered(['$ref', 'c'], ['$id', 2], ['x', 1])],
		['x,$ref,$id', ordered(['x', 1], ['$ref', 'c'], ['$id', 2])], ['$ref,$gt', ordered(['$ref', 'c'], ['$gt', 6])], ['$ref,$id,$foo', ordered(['$ref', 'c'], ['$id', 1], ['$foo', 1])],
		['$ref of $eq', ordered(['$ref', { $eq: 'c' }])]
	];

	for (const [name, condition] of elementRefs) {
		filters.push([`$elemMatch of ${name}`, { xs: { $elemMatch: condition } }]);
		updates.push([`$pull of ${name}`, { $pull: { xs: condition } }]);
	}

	// A $pull's object is a condition only led by an operator mongod reads one by; a row's _id no list or regex.
	updates.push(
		['$pull of $not', { $pull: { a: { $not: { $gt: 1 } } } }],
		['$pull of $maxDistance', { $pull: { a: { $maxDistance: 1 } } }],
		['$pull of $minDistance', { $pull: { a: { $minDistance: 1 } } }],
		['$pull of $where', { $pull: { a: { $where: 'true' } } }],
		['$pull of $x', { $pull: { a: { $x: 1 } } }],
		['$pull of $gt then $not', { $pull: { a: { $gt: 1, $not: { $gt: 5 } } } }]
	);
	upserts.push(
		['$setOnInsert _id a list', { $setOnInsert: { _id: [1] } }],
		['$set _id a regex', { $set: { _id: /x/ } }],
		['$set _id holding a list and a regex', { $set: { _id: { a: [1], r: /x/ } } }],
		['pipeline $set _id $literal a list', [{ $set: { _id: { $literal: [1] } } }]],
		['$push onto _id', { $push: { _id: 1 } }],
		['$addToSet $each onto _id', { $addToSet: { _id: { $each: [[1]] } } }],
		['$push a list below _id', { $push: { '_id.k': [1] } }]
	);
	seeds.push(['_id $eq a list', { _id: { $eq: [[1]] } }], ['_id $eq a regex', { _id: { $eq: /x/ } }]);
	documents.push(['_id holding a list and a regex', { _id: { a: [1], r: /x/ } }]);

	// mongod's internal keywords an $all element may not lead with, and the $_internal names it takes there.
	for (const op of ['$_internalEqHash', '$_internalExprGt', '$_internalExprGte', '$_internalExprLt', '$_internalExprLte', '$_internalSchemaAllElemMatchFromIndex', '$_internalSchemaBinDataEncryptedType', '$_internalSchemaBinDataSubType', '$_internalSchemaEq', '$_internalSchemaFmod', '$_internalSchemaMatchArrayIndex', '$_internalSchemaMaxItems', '$_internalSchemaMaxLength', '$_internalSchemaMinItems', '$_internalSchemaMinLength', '$_internalSchemaObjectMatch', '$_internalSchemaType', '$_internalSchemaUniqueItems', '$_internal', '$_internalFoo', '$_internalSchemaCond', '$_internalSchemaBinDataFLE2EncryptedType']) {
		filters.push([`$all of an element led by ${op}`, { a: { $all: [{ [op]: 1 }] } }]);
	}
	filters.push(
		['$all of matches, the second beside a field', { a: { $all: [{ $elemMatch: { b: 1 } }, ordered(['$elemMatch', { b: 1 }], ['y', 1])] } }],
		['$all of a match beside $x', { a: { $all: [ordered(['$elemMatch', { b: 1 }], ['$x', 1])] } }],
		['$all of a match beside $gt', { a: { $all: [ordered(['$elemMatch', { b: 1 }], ['$gt', 1])] } }]
	);

	return [
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name: `keys in values: ${name}`, raw })),
		...upserts.map(([name, raw]) => ({ grammar: 'upsert' as const, name: `keys in values: ${name}`, raw })),
		...documents.map(([name, raw]) => ({ grammar: 'document' as const, name: `keys in values: ${name}`, raw })),
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name: `keys in values: ${name}`, raw })),
		...seeds.map(([name, raw]) => ({ grammar: 'seed' as const, name: `keys in values: ${name}`, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name: `keys in values: ${name}`, raw }))
	];
}
