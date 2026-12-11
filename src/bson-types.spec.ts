/* eslint-disable @typescript-eslint/no-unused-vars */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Assert, Equals, Includes, Not } from './types.js';

import { BsonType, BsonTypeAlias, BsonTypeNumeric } from './bson-types.js';

describe('BsonTypeNumeric', () => {
	it('exists at runtime, with a number for every BsonType alias', () => {
		assert.equal(BsonTypeNumeric.int, 16);
		assert.equal(BsonTypeNumeric.minKey, -1);
		assert.deepEqual(Object.keys(BsonTypeNumeric).sort(), Object.keys(BsonType).sort());
	});
});

describe('BsonTypeAlias', () => {
	it('is every stored type\'s name and the number alias, which names no stored type', () => {
		type T1 = Assert<Equals<BsonTypeAlias, 'number' | BsonType>>;
		type T2 = Assert<Not<Includes<BsonType, 'number'>>>;
	});
});
