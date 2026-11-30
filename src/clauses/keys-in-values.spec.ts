import fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { arbKeyedValue, cloneClause, isSameClause } from '../testing/index.js';
import { mapValues, parseDocument, parseFilter, parseUpdate, serialize, storedValues } from './index.js';

type Tree = Parameters<typeof mapValues>[0];

/** Each place a clause holds a value, as a clause holding `value` there, and how it is read. */
const positions: Readonly<Record<string, [(value: unknown) => unknown, (raw: unknown) => Tree]>> = {
	'$addToSet': [value => ({ $addToSet: { a: value } }), parseUpdate],
	'$addToSet $each': [value => ({ $addToSet: { a: { $each: [value] } } }), parseUpdate],
	'$all': [value => ({ a: { $all: [value] } }), parseFilter],
	'$comment': [value => ({ $comment: value }), parseFilter],
	'$elemMatch field': [value => ({ a: { $elemMatch: { b: value } } }), parseFilter],
	'$eq': [value => ({ a: { $eq: value } }), parseFilter],
	'$exists': [value => ({ a: { $exists: value } }), parseFilter],
	'$gt': [value => ({ a: { $gt: value } }), parseFilter],
	'$in': [value => ({ a: { $in: [value] } }), parseFilter],
	'$literal': [value => [{ $set: { a: { $literal: value } } }], parseUpdate],
	'$max': [value => ({ $max: { a: value } }), parseUpdate],
	'$ne': [value => ({ a: { $ne: value } }), parseFilter],
	'$nin': [value => ({ a: { $nin: [value] } }), parseFilter],
	'$pull $eq': [value => ({ $pull: { a: { $eq: value } } }), parseUpdate],
	'$pullAll': [value => ({ $pullAll: { a: [value] } }), parseUpdate],
	'$push': [value => ({ $push: { a: value } }), parseUpdate],
	'$push $each': [value => ({ $push: { a: { $each: [value] } } }), parseUpdate],
	'$set': [value => ({ $set: { a: value } }), parseUpdate],
	'$setOnInsert': [value => ({ $setOnInsert: { a: value } }), parseUpdate],
	'$unset': [value => ({ $unset: { a: value } }), parseUpdate],
	'a document': [value => ({ a: value }), parseDocument],
	'a value compared whole': [value => ({ a: value }), parseFilter]
};

function parsed(parse: (raw: unknown) => Tree, raw: unknown): Tree | undefined {
	try {
		return parse(raw);
	} catch (error) {
		if (error instanceof Error && 'code' in error) return undefined;
		throw error;
	}
}

describe('keys inside values, drawn', () => {
	it('serialise back exactly, own keys and prototypes as given, map through a clone to the same clause, and touch no prototype', () => {
		const prototype = Object.getOwnPropertyNames(Object.prototype);

		for (const [name, [build, parse]] of Object.entries(positions)) {
			let taken = 0;

			fc.assert(fc.property(arbKeyedValue, (value) => {
				const raw = build(value);
				const tree = parsed(parse, raw);

				if (!tree) return;
				taken++;

				const mapped = mapValues(tree, () => true, ({ value: given }) => cloneClause(given));

				assert.ok(isSameClause(serialize(tree), raw), name);
				if (name === '$literal') {
					// A mapped constant goes back in `$literal` only where it would read as an expression.
					assert.ok(isSameClause(storedValues(mapped as never).map(({ value: stored }) => stored), storedValues(tree as never).map(({ value: stored }) => stored)), name);
				} else {
					assert.ok(isSameClause(serialize(mapped), raw), name);
				}
			}), { numRuns: 150, seed: 2_211 });

			assert.ok(taken > 50, `${name}: ${taken} of 150 taken`);
		}

		assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), prototype);
		assert.equal(Object.getPrototypeOf({}), Object.prototype);
	});
});
