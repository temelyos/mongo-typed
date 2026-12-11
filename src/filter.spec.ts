/* eslint-disable @typescript-eslint/no-unused-vars */
import { describe, it } from 'node:test';

import type { Assert, Equals, Includes, Not } from './types.js';

import { Condition, Filter, NearFilter, ObjFilter } from './filter.js';
import { GeoJson, GeoJsonMultiPolygon, GeoJsonPoint, GeoJsonPolygon } from './geo-json.js';
import { Identifiable } from './identifiable.js';

interface Role {
	bits: number[],
	flags: number,
	name: string,
	position: number
}

// Example schemas for testing
interface User {
	_id: string,
	address: {
		city?: string,
		legacyPoint: [number, number],
		location: GeoJsonPoint,
		region: GeoJsonPolygon,
		tupleLocation: [],
		zip: number,
		zones: GeoJsonMultiPolygon
	},
	age: number,
	isHuman?: boolean,
	name: string,
	roles?: Role[],
	tags: string[]
}

describe('Filter', () => {
	describe('$and', () => {
		it('should support $and operator', () => {
			type Actual = Filter<User>['$and'];
			type Expected = Filter<User>[];

			type T1 = Assert<Equals<Expected | undefined, Actual>>;
		});
	});

	describe('$all', () => {
		it('should allow $all for arrays', () => {
			type StringActual = Filter<User>['tags'];
			type ObjectActual = Filter<User>['roles'];
			type NumberActual = Filter<User>['roles.bits'];

			type T1 = Assert<Includes<StringActual, { $all: string[] }>>;
			type T2 = Assert<Includes<ObjectActual, { $all: Role[] }>>;
			type T3 = Assert<Includes<NumberActual, { $all: number[] }>>;
		});

		it('should allow $all of $elemMatch conditions, but not mixed with values', () => {
			type Actual = Filter<User>['roles'];

			type T1 = Assert<Includes<Actual, { $all: { $elemMatch: Filter<Role> }[] }>>;
			type T2 = Assert<Not<Includes<Actual, { $all: (Role | { $elemMatch: Filter<Role> })[] }>>>;
		});

		it('should NOT allow $all for non arrays', () => {
			type StringActual = Filter<User>['name'];
			type ObjectActual = Filter<User>['address'];
			type NumberActual = Filter<User>['age'];
			type BooleanActual = Filter<User>['isHuman'];

			type T1 = Assert<Not<Includes<StringActual, { $all: string[] }>>>;
			type T2 = Assert<Not<Includes<ObjectActual, { $all: User['address'][] }>>>;
			type T3 = Assert<Not<Includes<NumberActual, { $all: number[] }>>>;
			type T4 = Assert<Not<Includes<BooleanActual, { $all: boolean[] }>>>;
		});
	});

	describe('$bitsAllClear', () => {
		it('should allow bitwise operators on number field', () => {
			type Actual = Filter<User>['roles.flags'];

			type T1 = Assert<Includes<Actual, { $bitsAllClear: number }>>;
			type T2 = Assert<Includes<Filter<User>['roles.bits'], { $bitsAllClear: number }>>; // any element of an integer array
		});

		it('should only allow bitwise operators on integer fields', () => {
			type ActualArray = Filter<User>['tags'];
			type ActualString = Filter<User>['name'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Not<Includes<ActualArray, { $bitsAllClear: number }>>>;
			type T2 = Assert<Not<Includes<ActualString, { $bitsAllClear: number }>>>;
			type T3 = Assert<Not<Includes<ActualBoolean, { $bitsAllClear: number }>>>;
			type T4 = Assert<Not<Includes<ActualObject, { $bitsAllClear: number }>>>;
		});
	});

	describe('$bitsAllSet', () => {
		it('should allow bitwise operators on number field', () => {
			type Actual = Filter<User>['roles.flags'];

			type T1 = Assert<Includes<Actual, { $bitsAllSet: number }>>;
			type T2 = Assert<Includes<Filter<User>['roles.bits'], { $bitsAllSet: number }>>; // any element of an integer array
		});

		it('should only allow bitwise operators on integer fields', () => {
			type ActualArray = Filter<User>['tags'];
			type ActualString = Filter<User>['name'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Not<Includes<ActualArray, { $bitsAllSet: number }>>>;
			type T2 = Assert<Not<Includes<ActualString, { $bitsAllSet: number }>>>;
			type T3 = Assert<Not<Includes<ActualBoolean, { $bitsAllSet: number }>>>;
			type T4 = Assert<Not<Includes<ActualObject, { $bitsAllSet: number }>>>;
		});
	});

	describe('$bitsAnyClear', () => {
		it('should allow bitwise operators on number field', () => {
			type Actual = Filter<User>['roles.flags'];

			type T1 = Assert<Includes<Actual, { $bitsAnyClear: number }>>;
			type T2 = Assert<Includes<Filter<User>['roles.bits'], { $bitsAnyClear: number }>>; // any element of an integer array
		});

		it('should only allow bitwise operators on integer fields', () => {
			type ActualArray = Filter<User>['tags'];
			type ActualString = Filter<User>['name'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Not<Includes<ActualArray, { $bitsAnyClear: number }>>>;
			type T2 = Assert<Not<Includes<ActualString, { $bitsAnyClear: number }>>>;
			type T3 = Assert<Not<Includes<ActualBoolean, { $bitsAnyClear: number }>>>;
			type T4 = Assert<Not<Includes<ActualObject, { $bitsAnyClear: number }>>>;
		});
	});

	describe('$bitsAnySet', () => {
		it('should allow bitwise operators on number field', () => {
			type Actual = Filter<User>['roles.flags'];

			type T1 = Assert<Includes<Actual, { $bitsAnySet: number }>>;
			type T2 = Assert<Includes<Filter<User>['roles.bits'], { $bitsAnySet: number }>>; // any element of an integer array
		});

		it('should only allow bitwise operators on integer fields', () => {
			type ActualArray = Filter<User>['tags'];
			type ActualString = Filter<User>['name'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Not<Includes<ActualArray, { $bitsAnySet: number }>>>;
			type T2 = Assert<Not<Includes<ActualString, { $bitsAnySet: number }>>>;
			type T3 = Assert<Not<Includes<ActualBoolean, { $bitsAnySet: number }>>>;
			type T4 = Assert<Not<Includes<ActualObject, { $bitsAnySet: number }>>>;
		});
	});

	describe('$elemMatch', () => {
		it('should allow $elemMatch for array of primitive arrays', () => {
			type Actual = Filter<User>['tags'];

			type T1 = Assert<Includes<Actual, { $elemMatch: Condition<string> }>>;
		});
	});

	describe('$eq', () => {
		it('should allow direct equality condition on primitive fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, string>>;
			type T2 = Assert<Includes<ActualString, RegExp>>;

			type T4 = Assert<Not<Includes<ActualString, number>>>;
			type T5 = Assert<Not<Includes<ActualString, boolean>>>;
			type T6 = Assert<Not<Includes<ActualString, User['address']>>>;

			type T7 = Assert<Includes<ActualNumber, number>>;
			type T9 = Assert<Not<Includes<ActualNumber, string>>>;
			type T10 = Assert<Not<Includes<ActualNumber, boolean>>>;
			type T11 = Assert<Not<Includes<ActualNumber, User['address']>>>;

			type T12 = Assert<Includes<ActualBoolean, boolean>>;
			type T14 = Assert<Not<Includes<ActualBoolean, string>>>;
			type T15 = Assert<Not<Includes<ActualBoolean, number>>>;
			type T16 = Assert<Not<Includes<ActualBoolean, User['address']>>>;

			type T17 = Assert<Includes<ActualObject, User['address']>>;
			type T19 = Assert<Not<Includes<ActualObject, string>>>;
			type T20 = Assert<Not<Includes<ActualObject, number>>>;
			type T21 = Assert<Not<Includes<ActualObject, boolean>>>;
		});

		it('should allow dot notation for nested object field', () => {
			type ActualString = Filter<User>['address.city'];
			type ActualNumber = Filter<User>['address.zip'];

			type T1 = Assert<Includes<ActualString, string>>;
			type T2 = Assert<Includes<ActualString, RegExp>>;

			type T4 = Assert<Not<Includes<ActualString, number>>>;
			type T5 = Assert<Not<Includes<ActualString, boolean>>>;
			type T6 = Assert<Not<Includes<ActualString, User['address']>>>;

			type T7 = Assert<Includes<ActualNumber, number>>;

			type T9 = Assert<Not<Includes<ActualNumber, string>>>;
			type T10 = Assert<Not<Includes<ActualNumber, boolean>>>;
			type T11 = Assert<Not<Includes<ActualNumber, User['address']>>>;
		});

		it('should allow $eq with element value on array fields', () => {
			type ActualStringArray = Filter<User>['tags'];
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Includes<ActualStringArray, { $eq: string }>>;
			type T2 = Assert<Includes<ActualObjectArray, { $eq: Role }>>;
			type T3 = Assert<Includes<ActualStringArray, { $eq: string[] }>>;
			type T4 = Assert<Includes<ActualObjectArray, { $eq: Role[] }>>;
		});

		it('should allow $eq operator for all fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $eq: string }>>;
			type T2 = Assert<Not<Includes<ActualString, { $eq: RegExp }>>>;
			type T4 = Assert<Not<Includes<ActualString, { $eq: number }>>>;
			type T5 = Assert<Not<Includes<ActualString, { $eq: boolean }>>>;
			type T6 = Assert<Not<Includes<ActualString, { $eq: User['address'] }>>>;

			type T8 = Assert<Includes<ActualNumber, { $eq: number }>>;
			type T9 = Assert<Not<Includes<ActualNumber, { $eq: string }>>>;
			type T10 = Assert<Not<Includes<ActualNumber, { $eq: boolean }>>>;
			type T11 = Assert<Not<Includes<ActualNumber, { $eq: User['address'] }>>>;

			type T13 = Assert<Includes<ActualBoolean, { $eq: boolean }>>;
			type T14 = Assert<Not<Includes<ActualBoolean, { $eq: string }>>>;
			type T15 = Assert<Not<Includes<ActualBoolean, { $eq: number }>>>;
			type T16 = Assert<Not<Includes<ActualBoolean, { $eq: User['address'] }>>>;

			type T18 = Assert<Includes<ActualObject, { $eq: User['address'] }>>;
			type T19 = Assert<Not<Includes<ActualObject, { $eq: string }>>>;
			type T20 = Assert<Not<Includes<ActualObject, { $eq: number }>>>;
			type T21 = Assert<Not<Includes<ActualObject, { $eq: boolean }>>>;
		});
	});

	describe('$exists', () => {
		it('should allow $exists operator for all fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $exists: true }>>;
			type T2 = Assert<Includes<ActualString, { $exists: false }>>;
			type T3 = Assert<Includes<ActualNumber, { $exists: true }>>;
			type T4 = Assert<Includes<ActualNumber, { $exists: false }>>;
			type T5 = Assert<Includes<ActualBoolean, { $exists: true }>>;
			type T6 = Assert<Includes<ActualBoolean, { $exists: false }>>;
			type T7 = Assert<Includes<ActualObject, { $exists: true }>>;
			type T8 = Assert<Includes<ActualObject, { $exists: false }>>;
		});
	});

	describe('$geoIntersects', () => {
		it('should allow $geoIntersects on GeoJSON fields', () => {
			type Actual = Filter<User>['address.location'];

			interface Expect { $geoIntersects: { $geometry: GeoJson } }

			type T1 = Assert<Includes<Actual, Expect>>;
		});

		it('should NOT allow $geoIntersects on non-geo field', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Not<Includes<Actual, { $geoIntersects: { $geometry: GeoJson } }>>>;
		});
	});

	describe('$geoWithin', () => {
		it('should allow $geoWithin on Polygon field', () => {
			type Actual = Filter<User>['address.region'];
			interface Expect { $geoWithin: { $geometry: GeoJsonMultiPolygon | GeoJsonPolygon } }
			type T1 = Assert<Includes<Actual, Expect>>;
		});

		it('should allow $geoWithin on MultiPolygon field', () => {
			type Actual = Filter<User>['address.zones'];
			interface Expect { $geoWithin: { $geometry: GeoJsonMultiPolygon | GeoJsonPolygon } }
			type T1 = Assert<Includes<Actual, Expect>>;
		});

		it('should NOT allow $geoWithin on non-geo field', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Not<Includes<Actual, { $geoWithin: { $geometry: GeoJsonPolygon } }>>>;
		});

		it('should accept $geoWithin with $geometry wrapper on Polygon field', () => {
			type Actual = Filter<User>['address.region'];

			type T1 = Assert<Includes<Actual, { $geoWithin: { $geometry: GeoJsonPolygon } }>>;
			type T2 = Assert<Includes<Actual, { $geoWithin: { $geometry: GeoJsonMultiPolygon } }>>;
		});

		it('should NOT accept $geoWithin with bare GeoJson (no $geometry wrapper)', () => {
			type Actual = Filter<User>['address.region'];

			type T1 = Assert<Not<Includes<Actual, { $geoWithin: GeoJsonPolygon }>>>;
		});
	});

	describe('$gt', () => {
		it('should allow $gt operator for all fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $gt: string }>>;
			type T4 = Assert<Not<Includes<ActualString, { $gt: number }>>>;
			type T5 = Assert<Not<Includes<ActualString, { $gt: boolean }>>>;
			type T6 = Assert<Not<Includes<ActualString, { $gt: User['address'] }>>>;

			type T8 = Assert<Includes<ActualNumber, { $gt: number }>>;
			type T9 = Assert<Not<Includes<ActualNumber, { $gt: string }>>>;
			type T10 = Assert<Not<Includes<ActualNumber, { $gt: boolean }>>>;
			type T11 = Assert<Not<Includes<ActualNumber, { $gt: User['address'] }>>>;

			type T13 = Assert<Includes<ActualBoolean, { $gt: boolean }>>;
			type T14 = Assert<Not<Includes<ActualBoolean, { $gt: string }>>>;
			type T15 = Assert<Not<Includes<ActualBoolean, { $gt: number }>>>;
			type T16 = Assert<Not<Includes<ActualBoolean, { $gt: User['address'] }>>>;

			type T18 = Assert<Includes<ActualObject, { $gt: User['address'] }>>;
			type T19 = Assert<Not<Includes<ActualObject, { $gt: string }>>>;
			type T20 = Assert<Not<Includes<ActualObject, { $gt: number }>>>;
			type T21 = Assert<Not<Includes<ActualObject, { $gt: boolean }>>>;
		});

		it('should match on array items instead of the array itself', () => {
			type ActualStringArray = Filter<User>['tags'];
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Includes<ActualStringArray, { $gt: string }>>;
			type T2 = Assert<Includes<ActualObjectArray, { $gt: Role }>>;
		});
	});

	describe('$gte', () => {
		it('should allow $gte operator for all fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $gte: string }>>;
			type T4 = Assert<Not<Includes<ActualString, { $gte: number }>>>;
			type T5 = Assert<Not<Includes<ActualString, { $gte: boolean }>>>;
			type T6 = Assert<Not<Includes<ActualString, { $gte: User['address'] }>>>;

			type T8 = Assert<Includes<ActualNumber, { $gte: number }>>;
			type T9 = Assert<Not<Includes<ActualNumber, { $gte: string }>>>;
			type T10 = Assert<Not<Includes<ActualNumber, { $gte: boolean }>>>;
			type T11 = Assert<Not<Includes<ActualNumber, { $gte: User['address'] }>>>;

			type T13 = Assert<Includes<ActualBoolean, { $gte: boolean }>>;
			type T14 = Assert<Not<Includes<ActualBoolean, { $gte: string }>>>;
			type T15 = Assert<Not<Includes<ActualBoolean, { $gte: number }>>>;
			type T16 = Assert<Not<Includes<ActualBoolean, { $gte: User['address'] }>>>;

			type T18 = Assert<Includes<ActualObject, { $gte: User['address'] }>>;
			type T19 = Assert<Not<Includes<ActualObject, { $gte: string }>>>;
			type T20 = Assert<Not<Includes<ActualObject, { $gte: number }>>>;
			type T21 = Assert<Not<Includes<ActualObject, { $gte: boolean }>>>;
		});

		it('should match on array items instead of the array itself', () => {
			type ActualStringArray = Filter<User>['tags'];
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Includes<ActualStringArray, { $gte: string }>>;
			type T2 = Assert<Includes<ActualObjectArray, { $gte: Role }>>;
		});
	});

	describe('$in', () => {
		it('should allow $in operator for primitive fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $in: string[] }>>;
			type T2 = Assert<Not<Includes<ActualString, { $in: string[][] }>>>;
			type T3 = Assert<Includes<ActualNumber, { $in: number[] }>>;
			type T4 = Assert<Not<Includes<ActualNumber, { $in: number[][] }>>>;
			type T5 = Assert<Includes<ActualBoolean, { $in: boolean[] }>>;
			type T6 = Assert<Not<Includes<ActualBoolean, { $in: boolean[][] }>>>;
			type T7 = Assert<Includes<ActualObject, { $in: User['address'][] }>>;
			type T8 = Assert<Not<Includes<ActualObject, { $in: User['address'][][] }>>>;
		});

		it('should allow both arrays and array of arrays for array fields', () => {
			type ActualArray = Filter<User>['tags'];

			type T1 = Assert<Includes<ActualArray, { $in: string[] }>>;
			type T2 = Assert<Includes<ActualArray, { $in: string[][] }>>;
			type T3 = Assert<Includes<ActualArray, { $in: (RegExp | string)[] }>>;
		});

		it('should allow regular expressions for string fields only', () => {
			type T1 = Assert<Includes<Filter<User>['name'], { $in: (RegExp | string)[] }>>;
			type T2 = Assert<Not<Includes<Filter<User>['age'], { $in: RegExp[] }>>>;
		});
	});

	describe('$jsonSchema', () => {
		it('should allow $jsonSchema with bsonType string', () => {
			type Actual = Filter<User>;

			type T1 = Assert<Includes<Actual, {
				$jsonSchema: { bsonType: 'string' }
			}>>;
		});

		it('should allow $jsonSchema with bsonType array', () => {
			type Actual = Filter<User>;

			type T1 = Assert<Includes<Actual, {
				$jsonSchema: { bsonType: ['array'] }
			}>>;
		});

		it('should allow $jsonSchema with properties', () => {
			type Actual = Filter<User>;

			type T1 = Assert<Includes<Actual, {
				$jsonSchema: {
					bsonType: 'object',
					properties: {
						username: { bsonType: 'string', minLength: 3 }
					},
					required: ['username']
				}
			}>>;
		});

		it('should allow $jsonSchema with nested items for arrays', () => {
			type Actual = Filter<User>;

			type T1 = Assert<Includes<Actual, {
				$jsonSchema: {
					bsonType: 'array',
					items: { bsonType: 'string' },
					minItems: 1
				}
			}>>;
		});

		it('should NOT allow $jsonSchema with unsupported keywords like const', () => {
			type Actual = Filter<User>;

			type T1 = Assert<Not<Includes<Actual, {
				$jsonSchema: {
					const: 'admin'
				}
			}>>>;
		});
	});

	describe('$lt', () => {
		it('should allow $lt operator for all fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $lt: string }>>;
			type T4 = Assert<Not<Includes<ActualString, { $lt: number }>>>;
			type T5 = Assert<Not<Includes<ActualString, { $lt: boolean }>>>;
			type T6 = Assert<Not<Includes<ActualString, { $lt: User['address'] }>>>;

			type T8 = Assert<Includes<ActualNumber, { $lt: number }>>;
			type T9 = Assert<Not<Includes<ActualNumber, { $lt: string }>>>;
			type T10 = Assert<Not<Includes<ActualNumber, { $lt: boolean }>>>;
			type T11 = Assert<Not<Includes<ActualNumber, { $lt: User['address'] }>>>;

			type T13 = Assert<Includes<ActualBoolean, { $lt: boolean }>>;
			type T14 = Assert<Not<Includes<ActualBoolean, { $lt: string }>>>;
			type T15 = Assert<Not<Includes<ActualBoolean, { $lt: number }>>>;
			type T16 = Assert<Not<Includes<ActualBoolean, { $lt: User['address'] }>>>;

			type T18 = Assert<Includes<ActualObject, { $lt: User['address'] }>>;
			type T19 = Assert<Not<Includes<ActualObject, { $lt: string }>>>;
			type T20 = Assert<Not<Includes<ActualObject, { $lt: number }>>>;
			type T21 = Assert<Not<Includes<ActualObject, { $lt: boolean }>>>;
		});

		it('should match on array items instead of the array itself', () => {
			type ActualStringArray = Filter<User>['tags'];
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Includes<ActualStringArray, { $lt: string }>>;
			type T2 = Assert<Includes<ActualObjectArray, { $lt: Role }>>;
		});
	});

	describe('$lte', () => {
		it('should allow $lte operator for all fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $lte: string }>>;
			type T4 = Assert<Not<Includes<ActualString, { $lte: number }>>>;
			type T5 = Assert<Not<Includes<ActualString, { $lte: boolean }>>>;
			type T6 = Assert<Not<Includes<ActualString, { $lte: User['address'] }>>>;

			type T8 = Assert<Includes<ActualNumber, { $lte: number }>>;
			type T9 = Assert<Not<Includes<ActualNumber, { $lte: string }>>>;
			type T10 = Assert<Not<Includes<ActualNumber, { $lte: boolean }>>>;
			type T11 = Assert<Not<Includes<ActualNumber, { $lte: User['address'] }>>>;

			type T13 = Assert<Includes<ActualBoolean, { $lte: boolean }>>;
			type T14 = Assert<Not<Includes<ActualBoolean, { $lte: string }>>>;
			type T15 = Assert<Not<Includes<ActualBoolean, { $lte: number }>>>;
			type T16 = Assert<Not<Includes<ActualBoolean, { $lte: User['address'] }>>>;

			type T18 = Assert<Includes<ActualObject, { $lte: User['address'] }>>;
			type T19 = Assert<Not<Includes<ActualObject, { $lte: string }>>>;
			type T20 = Assert<Not<Includes<ActualObject, { $lte: number }>>>;
			type T21 = Assert<Not<Includes<ActualObject, { $lte: boolean }>>>;
		});

		it('should match on array items instead of the array itself', () => {
			type ActualStringArray = Filter<User>['tags'];
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Includes<ActualStringArray, { $lte: string }>>;
			type T2 = Assert<Includes<ActualObjectArray, { $lte: Role }>>;
		});
	});

	describe('$maxDistance', () => {
		it('should allow $maxDistance on GeoJsonPoint', () => {
			type Actual = Filter<User>['address.location'];
			type T1 = Assert<Includes<Actual, { $maxDistance: number }>>;
		});

		it('should allow $maxDistance on [number, number]', () => {
			type Actual = Filter<User>['address.location.coordinates'];
			type T1 = Assert<Includes<Actual, { $maxDistance: number }>>;
		});

		it('should NOT allow $maxDistance on string field', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Not<Includes<Actual, { $maxDistance: [number, number] }>>>;
			type T2 = Assert<Not<Includes<Actual, { $maxDistance: NearFilter }>>>;
		});
	});

	describe('$minDistance', () => {
		it('should allow $minDistance on GeoJsonPoint', () => {
			type Actual = Filter<User>['address.location'];
			type T1 = Assert<Includes<Actual, { $minDistance: number }>>;
		});

		it('should allow $minDistance on [number, number]', () => {
			type Actual = Filter<User>['address.location.coordinates'];
			type T1 = Assert<Includes<Actual, { $minDistance: number }>>;
		});

		it('should NOT allow $minDistance on string field', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Not<Includes<Actual, { $minDistance: [number, number] }>>>;
			type T2 = Assert<Not<Includes<Actual, { $minDistance: NearFilter }>>>;
		});
	});

	describe('$mod', () => {
		it('should allow $mod on numeric fields', () => {
			type Actual = Filter<User>['age'];

			type T1 = Assert<Includes<Actual, { $mod: [number, number] }>>;
			type T2 = Assert<Includes<Filter<User>['roles.bits'], { $mod: [number, number] }>>; // any element
		});

		it('should NOT allow $mod on non-numeric fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Not<Includes<ActualString, { $mod: [number, number] }>>>;
			type T2 = Assert<Not<Includes<ActualBoolean, { $mod: [number, number] }>>>;
			type T3 = Assert<Not<Includes<ActualObject, { $mod: [number, number] }>>>;
		});
	});

	describe('$ne', () => {
		it('should allow $ne operator for all fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $ne: string }>>;
			type T2 = Assert<Not<Includes<ActualString, { $ne: RegExp }>>>; // Mongo: "Can't have regex as arg to $ne"

			type T4 = Assert<Not<Includes<ActualString, { $ne: number }>>>;
			type T5 = Assert<Not<Includes<ActualString, { $ne: boolean }>>>;
			type T6 = Assert<Not<Includes<ActualString, { $ne: User['address'] }>>>;

			type T8 = Assert<Includes<ActualNumber, { $ne: number }>>;
			type T9 = Assert<Not<Includes<ActualNumber, { $ne: string }>>>;
			type T10 = Assert<Not<Includes<ActualNumber, { $ne: boolean }>>>;
			type T11 = Assert<Not<Includes<ActualNumber, { $ne: User['address'] }>>>;

			type T13 = Assert<Includes<ActualBoolean, { $ne: boolean }>>;
			type T14 = Assert<Not<Includes<ActualBoolean, { $ne: string }>>>;
			type T15 = Assert<Not<Includes<ActualBoolean, { $ne: number }>>>;
			type T16 = Assert<Not<Includes<ActualBoolean, { $ne: User['address'] }>>>;

			type T18 = Assert<Includes<ActualObject, { $ne: User['address'] }>>;
			type T19 = Assert<Not<Includes<ActualObject, { $ne: string }>>>;
			type T20 = Assert<Not<Includes<ActualObject, { $ne: number }>>>;
			type T21 = Assert<Not<Includes<ActualObject, { $ne: boolean }>>>;
		});
	});

	describe('$near', () => {
		it('should allow $near on GeoJsonPoint', () => {
			type Actual = Filter<User>['address.location'];
			type T1 = Assert<Includes<Actual, { $near: NearFilter }>>;
		});

		it('should allow $near on [number, number]', () => {
			type Actual = Filter<User>['address.location.coordinates'];
			type T1 = Assert<Includes<Actual, { $near: [number, number] }>>;
		});

		it('should NOT allow $near on string field', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Not<Includes<Actual, { $near: [number, number] }>>>;
			type T2 = Assert<Not<Includes<Actual, { $near: NearFilter }>>>;
		});
	});

	describe('$nearSphere', () => {
		it('should allow $nearSphere on GeoJsonPoint', () => {
			type Actual = Filter<User>['address.location'];
			type T4 = Assert<Includes<Actual, { $nearSphere: NearFilter }>>;
		});

		it('should NOT allow $nearSphere on [number, number]', () => {
			type Actual = Filter<User>['address.location.coordinates'];

			type T1 = Assert<Not<Includes<Actual, { $nearSphere: [number, number] }>>>;
			type T2 = Assert<Not<Includes<Actual, { $nearSphere: NearFilter }>>>;
		});

		it('should NOT allow $nearSphere on string', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Not<Includes<Actual, { $nearSphere: [number, number] }>>>;
			type T2 = Assert<Not<Includes<Actual, { $nearSphere: NearFilter }>>>;
		});
	});

	describe('$nin', () => {
		it('should allow $nin operator for primitive fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Includes<ActualString, { $nin: string[] }>>;
			type T2 = Assert<Not<Includes<ActualString, { $nin: string[][] }>>>;
			type T3 = Assert<Includes<ActualNumber, { $nin: number[] }>>;
			type T4 = Assert<Not<Includes<ActualNumber, { $nin: number[][] }>>>;
			type T5 = Assert<Includes<ActualBoolean, { $nin: boolean[] }>>;
			type T6 = Assert<Not<Includes<ActualBoolean, { $nin: boolean[][] }>>>;
			type T7 = Assert<Includes<ActualObject, { $nin: User['address'][] }>>;
			type T8 = Assert<Not<Includes<ActualObject, { $nin: User['address'][][] }>>>;
		});

		it('should allow both arrays and array of arrays for array fields', () => {
			type ActualArray = Filter<User>['tags'];

			type T1 = Assert<Includes<ActualArray, { $nin: string[] }>>;
			type T2 = Assert<Includes<ActualArray, { $nin: string[][] }>>;
			type T3 = Assert<Includes<ActualArray, { $nin: (RegExp | string)[] }>>;
		});

		it('should allow regular expressions for string fields only', () => {
			type T1 = Assert<Includes<Filter<User>['name'], { $nin: (RegExp | string)[] }>>;
			type T2 = Assert<Not<Includes<Filter<User>['age'], { $nin: RegExp[] }>>>;
		});
	});

	describe('$nor', () => {
		it('should support $nor operator', () => {
			type Actual = Filter<User>['$nor'];
			type Expected = Filter<User>[];

			type T1 = Assert<Equals<Expected | undefined, Actual>>;
		});
	});

	describe('$not', () => {
		it('should allow $not with RegExp on string fields', () => {
			type Actual = Filter<User>['name'];
			type T1 = Assert<Includes<Actual, { $not: RegExp }>>;
			type T2 = Assert<Includes<Filter<User>['tags'], { $not: RegExp }>>; // no element matches
		});

		it('should allow $not with FilterOperators on string fields', () => {
			type Actual = Filter<User>['name'];
			type T1 = Assert<Includes<Actual, { $not: { $regex: RegExp } }>>;
		});

		it('should allow $not with FilterOperators on number fields', () => {
			type Actual = Filter<User>['age'];
			type T1 = Assert<Includes<Actual, { $not: { $gt: number } }>>;
		});

		it('should NOT allow RegExp in $not on non-string fields', () => {
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];
			type ActualArray = Filter<User>['roles'];

			type T1 = Assert<Not<Includes<ActualNumber, { $not: RegExp }>>>;
			type T2 = Assert<Not<Includes<ActualBoolean, { $not: RegExp }>>>;
			type T3 = Assert<Not<Includes<ActualObject, { $not: RegExp }>>>;
			type T4 = Assert<Not<Includes<ActualArray, { $not: RegExp }>>>;
		});

		it('should allow $not with FilterOperators on object fields', () => {
			type Actual = Filter<User>['address'];
			type T6 = Assert<Includes<Actual, { $not: { $exists: boolean } }>>;
		});
	});

	describe('$options', () => {
		it('should allow $options on string fields', () => {
			type Actual = Filter<User>['name'];
			type T1 = Assert<Includes<Actual, { $options: string }>>;
			type T2 = Assert<Includes<Filter<User>['tags'], { $options: string, $regex: string }>>;
		});

		it('should NOT allow $options on non-string fields', () => {
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];
			type ActualArray = Filter<User>['roles'];

			type T1 = Assert<Not<Includes<ActualNumber, { $options: string }>>>;
			type T2 = Assert<Not<Includes<ActualBoolean, { $options: string }>>>;
			type T3 = Assert<Not<Includes<ActualObject, { $options: string }>>>;
			type T4 = Assert<Not<Includes<ActualArray, { $options: string }>>>;
		});
	});

	describe('$or', () => {
		it('should support $or operator', () => {
			type Actual = Filter<User>['$or'];
			type Expected = Filter<User>[];

			type T1 = Assert<Equals<Expected | undefined, Actual>>;
		});
	});

	describe('$rand', () => {
		it('should NOT be a valid query filter operator (aggregation-only)', () => {
			type ActualString = Filter<User>['name'];

			type T1 = Assert<Not<Includes<ActualString, { $rand: Record<string, never> }>>>;
		});
	});

	describe('$regex', () => {
		it('should allow regex for string fields', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Includes<Actual, RegExp | { $regex: RegExp | string }>>;
			type T5 = Assert<Includes<Filter<User>['tags'], { $regex: RegExp | string }>>; // any element of a string array

			type T2 = Assert<Not<Includes<Actual, number>>>;
			type T3 = Assert<Not<Includes<Actual, boolean>>>;
			type T4 = Assert<Not<Includes<Actual, User['address']>>>;
		});

		it('should NOT allow regex for non-string fields', () => {
			type ActualNumber = Filter<User>['age'];
			type ActualArray = Filter<User>['roles'];
			type ActualObj = Filter<User>['address'];

			type T1 = Assert<Not<Includes<ActualNumber, { $regex: RegExp | string }>>>;
			type T2 = Assert<Not<Includes<ActualArray, { $regex: RegExp | string }>>>;
			type T3 = Assert<Not<Includes<ActualObj, { $regex: RegExp | string }>>>;
		});
	});

	describe('$size', () => {
		it('should allow $size on array fields', () => {
			type ActualArray = Filter<User>['tags'];
			type ActualOptionalArray = Filter<User>['tags'];

			type T1 = Assert<Includes<ActualArray, { $size: number }>>;
			type T2 = Assert<Includes<ActualOptionalArray, { $size: number }>>;
		});

		it('should NOT allow $size on non-array fields', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];

			type T1 = Assert<Not<Includes<ActualString, { $size: number }>>>;
			type T2 = Assert<Not<Includes<ActualNumber, { $size: number }>>>;
			type T3 = Assert<Not<Includes<ActualBoolean, { $size: number }>>>;
			type T4 = Assert<Not<Includes<ActualObject, { $size: number }>>>;
		});
	});

	describe('$type', () => {
		it('should allow numeric $type on any field', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];
			type ActualArray = Filter<User>['tags'];
			type ActualOptionalArray = Filter<User>['tags'];

			type T1 = Assert<Includes<ActualString, { $type: 2 }>>;
			type T2 = Assert<Includes<ActualNumber, { $type: 16 }>>;
			type T3 = Assert<Includes<ActualBoolean, { $type: 8 }>>;
			type T4 = Assert<Includes<ActualObject, { $type: 3 }>>;
			type T5 = Assert<Includes<ActualArray, { $type: 4 }>>;
			type T6 = Assert<Includes<ActualOptionalArray, { $type: 4 }>>;
		});

		it('should allow alias $type on any field', () => {
			type ActualString = Filter<User>['name'];
			type ActualNumber = Filter<User>['age'];
			type ActualBoolean = Filter<User>['isHuman'];
			type ActualObject = Filter<User>['address'];
			type ActualArray = Filter<User>['tags'];
			type ActualOptionalArray = Filter<User>['tags'];

			type T1 = Assert<Includes<ActualString, { $type: 'string' }>>;
			type T2 = Assert<Includes<ActualNumber, { $type: 'int' }>>;
			type T3 = Assert<Includes<ActualBoolean, { $type: 'bool' }>>;
			type T4 = Assert<Includes<ActualObject, { $type: 'object' }>>;
			type T5 = Assert<Includes<ActualArray, { $type: 'array' }>>;
			type T6 = Assert<Includes<ActualOptionalArray, { $type: 'array' }>>;
		});

		it('should accept an array of $type values', () => {
			type Actual = Filter<User>['name'];

			type T1 = Assert<Includes<Actual, { $type: ('int' | 'string')[] }>>;
		});

		it('should accept the number alias, alone and in a list', () => {
			type T1 = Assert<Includes<Filter<User>['age'], { $type: 'number' }>>;
			type T2 = Assert<Includes<Filter<User>['name'], { $type: 'number' }>>;
			type T3 = Assert<Includes<Filter<User>['name'], { $type: ('number' | 'string')[] }>>;
		});

		it('should accept a readonly list, as bsonType does', () => {
			const types = ['number', 'string', 2] as const;
			type T1 = Assert<Includes<Filter<User>['name'], { $type: typeof types }>>;
			type T2 = Assert<Not<Includes<Filter<User>['name'], { $type: readonly ['boolean'] }>>>;
		});

		it('should not accept a name mongod does not know', () => {
			type T1 = Assert<Not<Includes<Filter<User>['isHuman'], { $type: 'boolean' }>>>;
			type T2 = Assert<Not<Includes<Filter<User>['age'], { $type: 'integer' }>>>;
		});
	});

	describe('$geoWithin legacy shapes', () => {
		it('should accept $box on [number, number] field', () => {
			type Actual = Filter<User>['address.legacyPoint'];

			type T1 = Assert<Includes<Actual, { $geoWithin: { $box: [[number, number], [number, number]] } }>>;
		});

		it('should accept $center on [number, number] field', () => {
			type Actual = Filter<User>['address.legacyPoint'];

			type T1 = Assert<Includes<Actual, { $geoWithin: { $center: [[number, number], number] } }>>;
		});

		it('should accept $centerSphere on [number, number] field', () => {
			type Actual = Filter<User>['address.legacyPoint'];

			type T1 = Assert<Includes<Actual, { $geoWithin: { $centerSphere: [[number, number], number] } }>>;
		});

		it('should accept $polygon on [number, number] field', () => {
			type Actual = Filter<User>['address.legacyPoint'];

			type T1 = Assert<Includes<Actual, { $geoWithin: { $polygon: [number, number][] } }>>;
		});

		it('should NOT allow legacy shapes on GeoJson fields', () => {
			type Actual = Filter<User>['address.region'];

			type T1 = Assert<Not<Includes<Actual, { $geoWithin: { $box: [[number, number], [number, number]] } }>>>;
		});
	});

	describe('$expr', () => {
		it('should accept $expr at the top-level filter with a valid aggregation expression', () => {
			type T1 = Assert<Includes<Filter<User>, { $expr: { $gt: ['$age', 18] } }>>;
		});

		it('should take the same expressions whatever the schema, field references by any name included', () => {
			type T1 = Assert<Equals<ObjFilter<User>['$expr'], ObjFilter<{ other: number }>['$expr']>>;
			type T2 = Assert<Includes<Filter<User>, { $expr: { $eq: ['$name', '$$ROOT.name'] } }>>;
			type T3 = Assert<Includes<Filter<User>, { $expr: { $gt: [{ $size: '$tags' }, { $add: ['$age', 1] }] } }>>;
		});

		it('should NOT take an operator object with a second key in $expr', () => {
			// @ts-expect-error `y` is no operand of $eq
			const filter: Filter<User> = { $expr: { $eq: ['$name', 'x'], y: 1 } };
		});

		it('should NOT accept $expr on a field, which Mongo refuses ($expr is top-level only)', () => {
			type T1 = Assert<Not<Includes<Filter<User>['age'], { $expr: { $gt: ['$age', 18] } }>>>;
			type T2 = Assert<Not<Includes<Filter<User>['address'], { $expr: { $eq: ['$address.city', 'x'] } }>>>;
		});
	});

	describe('implicit array element matching', () => {
		it('should allow bare element value on string array fields', () => {
			type ActualStringArray = Filter<User>['tags'];

			type T1 = Assert<Includes<ActualStringArray, string>>;
		});

		it('should allow bare element value on object array fields', () => {
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Includes<ActualObjectArray, Role>>;
		});

		it('should still allow full array value on array fields', () => {
			type ActualStringArray = Filter<User>['tags'];
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Includes<ActualStringArray, string[]>>;
			type T2 = Assert<Includes<ActualObjectArray, Role[]>>;
		});

		it('should NOT allow wrong element type on array fields', () => {
			type ActualStringArray = Filter<User>['tags'];
			type ActualObjectArray = Filter<User>['roles'];

			type T1 = Assert<Not<Includes<ActualStringArray, number>>>;
			type T2 = Assert<Not<Includes<ActualObjectArray, string>>>;
		});
	});

	describe('paths through arrays of documents', () => {
		interface Order {
			createdAt: Date,
			lines: { item: { sku: string, tags: string[] }, qty: number }[]
		}

		it('should type a path that goes more than one level below an array without an index', () => {
			type T1 = Assert<Equals<Filter<Order>['lines.item.sku'], Condition<string, true> | undefined>>;
			type T2 = Assert<Not<Includes<Filter<Order>['lines.item.sku'], number>>>;
			type T3 = Assert<Not<Includes<Filter<Order>['lines.item.sku'], { $gt: number }>>>;
			type T4 = Assert<Includes<Filter<Order>['lines.item.tags'], { $all: string[] }>>;
		});

		it('should match an indexed path the same way, null besides: the position may lie past the end', () => {
			type T1 = Assert<Equals<Filter<Order>['lines.0.item.sku'], Condition<string, true, null> | undefined>>;
		});
	});

	describe('leaf objects', () => {
		interface Event {
			at: Date,
			pattern: RegExp
		}

		it('should NOT accept a partial Date or RegExp as the value of one', () => {
			type T1 = Assert<Not<Includes<Filter<Event>['at'], { getTime: () => number }>>>;
			type T2 = Assert<Not<Includes<Filter<Event>['pattern'], { source: string }>>>;
			type T3 = Assert<Includes<Filter<Event>['at'], Date | { $gte: Date }>>;
		});
	});

	// -------------------------------------------------------------------------
	// Generic variance
	//
	// When operators using recursive structural types (e.g. $arrayElemAt,
	// TypedFieldRef) were added, they introduced structural checks that
	// TypeScript could not reduce for generic type parameters, breaking
	// assignability of ObjFilter in either direction. These tests pin the
	// two real-world patterns that regressed so they can't silently break
	// again.
	// -------------------------------------------------------------------------
	describe('generic variance', () => {
		it('should allow ObjFilter<Identifiable> to be assigned where ObjFilter<T extends Identifiable> is expected', () => {
			// Regression for pattern used in consumers like:
			//   const conditions: Filter<Identifiable> = { _id: { $in: ids } };
			//   store.find({ where: conditions });
			// where store.find accepts `where?: ObjFilter<z.infer<T>>`.
			function test<T extends Identifiable>(): ObjFilter<T> {
				const wider: ObjFilter<Identifiable> = { _id: { $in: [] } };

				return wider;
			}
		});

		it('should allow overload with ObjFilter<T> to have an implementation signature using ObjFilter<Identifiable>', () => {
			// Regression for overload-compat pattern used in consumers like:
			//   function applyFilter<T extends Schema>(
			//     fields: Field<T>[], where: ObjFilter<z.infer<T>>
			//   ): ...;
			//   function applyFilter<T extends Schema>(
			//     fields: Field<T>[], where?: ObjFilter<Identifiable>
			//   ) { ... }
			// The implementation signature's ObjFilter<Identifiable> must accept
			// the overload's ObjFilter<z.infer<T>>. TS2394 triggers if not.
			function applyFilter<T extends Identifiable>(where: ObjFilter<T>): void;
			function applyFilter<T extends Identifiable>(where?: ObjFilter<T>): undefined | void;
			function applyFilter<T extends Identifiable>(where?: ObjFilter<Identifiable>): undefined | void {
				return undefined;
			}
		});
	});

	describe('null where a field may be missing', () => {
		interface Invoice {
			_id: string,
			contact: null | { city: string },
			customer?: { name: string, tags: string[] },
			lines: { note?: string, qty: number }[],
			paymentState?: 'paid' | 'unpaid',
			tags?: string[],
			total: number
		}

		it('takes null on an optional field: the shorthand, $eq, $ne, $in and $nin', () => {
			const filters: Filter<Invoice>[] = [
				{ paymentState: null },
				{ paymentState: { $eq: null } },
				{ paymentState: { $ne: null } },
				{ paymentState: { $in: [null, 'paid'] } },
				{ paymentState: { $nin: [null] } },
				{ paymentState: { $not: { $eq: null } } },
				{ tags: null },
				{ tags: { $in: [null, 'a'] } },
				{ 'lines.note': null }
			];
		});

		it('takes null on a path through an optional or nullable parent, which leaves it missing', () => {
			const filters: Filter<Invoice>[] = [
				{ 'customer.name': null },
				{ 'customer.name': { $ne: null } },
				{ 'customer.name': { $in: [null, 'x'] } },
				{ 'customer.tags': null },
				{ 'contact.city': { $eq: null } }
			];

			type T1 = Assert<Includes<Exclude<Filter<Invoice>['customer.name'], undefined>, null>>;
			type T2 = Assert<Includes<Exclude<Filter<Invoice>['contact.city'], undefined>, null>>;
		});

		it('takes null on a record or index-signature key, a key some member of a union lacks, and an array position', () => {
			interface Shapes {
				lines: { note?: string, qty: number }[],
				rec: Record<string, number>,
				recObj: Record<string, { x: number }>,
				tags: string[],
				u: { type: 'a', x: { y: number } } | { type: 'b' }
			}

			const filters: Filter<Shapes>[] = [
				{ 'rec.k': null },
				{ 'rec.k': { $in: [null, 1] } },
				{ 'recObj.k.x': null },
				{ 'u.x.y': null },
				{ 'u.x': { $ne: null } },
				{ 'lines.5.qty': null },
				{ 'tags.0': null },
				{ 'tags.0': { $nin: [null] } },
				{ lines: { $elemMatch: { note: null } } }
			];
			const indexed: Filter<{ [key: string]: number }> = { x: null };
			const loose: Filter<{ anything: any, unknown: unknown }>[] = [{ anything: null }, { unknown: null }, { 'anything.x': null }];

			// @ts-expect-error every member holds type
			const type: Filter<Shapes> = { 'u.type': null };
			// @ts-expect-error qty is required in each element, and lines is required
			const element: Filter<Shapes> = { 'lines.qty': null };
			// @ts-expect-error tags is required
			const tags: Filter<Shapes> = { tags: null };
			// @ts-expect-error nor in an element filter
			const elementFilter: Filter<Shapes> = { lines: { $elemMatch: { qty: null } } };
			// @ts-expect-error a record's key takes null, not undefined
			const recordUndefined: Filter<Shapes> = { 'rec.k': { $in: [undefined] } };
		});

		it('takes no null on a fixed tuple position, which is always there; an optional or rest one may be missing', () => {
			interface Points {
				loc: [number, number],
				open: [number, number?],
				pairs: [{ x: number }, { x: number }],
				rest: [string, ...number[]],
				rloc: readonly [string, number]
			}

			const filters: Filter<Points>[] = [{ 'open.1': null }, { 'rest.1': null }, { 'rest.5': { $in: [null, 1] } }];

			// @ts-expect-error a fixed tuple has each position
			const first: Filter<Points> = { 'loc.0': null };
			// @ts-expect-error a readonly one too
			const second: Filter<Points> = { 'rloc.1': null };
			// @ts-expect-error nor in $in
			const within: Filter<Points> = { 'loc.1': { $in: [null, 1] } };
			// @ts-expect-error below a fixed position, by what lies there
			const below: Filter<Points> = { 'pairs.0.x': null };
		});

		it('takes null on a key declared beside an index signature: DotNotation names it by the signature, as one path', () => {
			interface Mixed { mixed: { [key: string]: string, id: string } }

			type T1 = Assert<Includes<Exclude<Filter<Mixed>['mixed.id'], undefined>, null>>;
			type T2 = Assert<Equals<Filter<Mixed>['mixed.id'], Filter<Mixed>['mixed.other']>>;
		});

		it('takes no null on a required, non-nullable field, at the top or through required parents', () => {
			// @ts-expect-error total can't be missing
			const shorthand: Filter<Invoice> = { total: null };
			// @ts-expect-error total can't be missing
			const equals: Filter<Invoice> = { total: { $eq: null } };
			// @ts-expect-error total can't be missing
			const notEquals: Filter<Invoice> = { total: { $ne: null } };
			// @ts-expect-error total can't be missing
			const within: Filter<Invoice> = { total: { $in: [null, 1] } };
			// @ts-expect-error total can't be missing
			const without: Filter<Invoice> = { total: { $nin: [null] } };
			// @ts-expect-error qty can't be missing, nor can lines
			const element: Filter<Invoice> = { 'lines.qty': null };
			// @ts-expect-error $gt takes no null it didn't take before
			const greater: Filter<Invoice> = { paymentState: { $gt: null } };
			// @ts-expect-error a path through an optional parent takes null, not undefined
			const undefinedIn: Filter<Invoice> = { 'customer.name': { $in: [undefined] } };
			// @ts-expect-error nor in $nin
			const undefinedNotIn: Filter<Invoice> = { 'customer.name': { $nin: [undefined] } };

			type T1 = Assert<Not<Includes<Exclude<Filter<Invoice>['total'], undefined>, null>>>;
		});
	});
});
