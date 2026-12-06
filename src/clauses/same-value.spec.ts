import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mergeProjections, narrowProjection, parseProjection } from './index.js';
import { isSameBson, isSameSent, isSameValue } from './same-value.js';

/** Shaped as bson 7's Binary: its bytes in `buffer` up to `position`, its `sub_type`, and a `toJSON` of the bytes alone. */
class Binary {
	readonly buffer: Uint8Array;
	readonly position: number;

	constructor(bytes: readonly number[], subType: number) {
		// Room to spare past `position`, as bson's own buffer has.
		this.buffer = new Uint8Array([...bytes, 0, 0]);
		this.position = bytes.length;
		// bson's own name for it, which no property declaration here may spell.
		Object.defineProperty(this, 'sub_type', { enumerable: true, value: subType });
	}

	toJSON(): string {
		return Buffer.from(this.buffer.subarray(0, this.position)).toString('base64');
	}
}

// A BSON class carries `_bsontype` from its prototype.
Object.defineProperty(Binary.prototype, '_bsontype', { value: 'Binary' });

/** A class carrying `type` as its `_bsontype` but none of the fields bson 7's class of it holds, with an `equals` of its own. */
function otherShape(type: string): (key: number) => object {
	const shape = class {
		readonly key: number;

		constructor(value: number) {
			this.key = value;
		}

		equals(other: unknown): boolean {
			return other instanceof shape && other.key === this.key;
		}
	};

	Object.defineProperty(shape.prototype, '_bsontype', { value: type });

	return key => new shape(key);
}

describe('BSON values compared by every part mongod compares', () => {
	const bytes = [1, 2, 3];

	it('a Binary by its subtype and bytes, not by its JSON alone', () => {
		const subtypes = [0, 4, 5, 6];

		for (const compare of [isSameSent, isSameBson, isSameValue]) {
			for (const left of subtypes) {
				for (const right of subtypes) assert.equal(compare(new Binary(bytes, left), new Binary(bytes, right)), left === right, `${compare.name}: subtype ${left} against ${right}`);
			}
			assert.equal(compare(new Binary(bytes, 0), new Binary([1, 2], 0)), false, `${compare.name}: other bytes`);
		}
	});

	it('leaves a value not shaped as bson 7\'s class of it to its equals', () => {
		for (const type of ['Binary', 'BSONRegExp', 'BSONSymbol', 'Code', 'DBRef', 'Timestamp']) {
			const make = otherShape(type);

			for (const compare of [isSameSent, isSameBson, isSameValue]) {
				assert.equal(compare(make(1), make(1)), true, `${compare.name}: ${type} alike`);
				assert.equal(compare(make(1), make(2)), false, `${compare.name}: ${type} apart`);
			}
		}
	});

	it('keeps a projection spec apart from one that differs only in a Binary subtype', () => {
		// Beside a kept field, so each is an inclusion.
		const at = (subType: number) => parseProjection({ items: { $elemMatch: { a: new Binary(bytes, subType) } }, name: 1 });
		const first = at(4);

		assert.equal(mergeProjections(first, at(4)), first, 'merge: one subtype');
		assert.equal(narrowProjection(first, at(4)), first, 'narrow: one subtype');
		assert.throws(() => mergeProjections(first, at(0)), { code: 'TransformRefused' }, 'merge: two subtypes');
		assert.throws(() => narrowProjection(first, at(0)), { code: 'TransformRefused' }, 'narrow: two subtypes');
	});

	it('reads a Map of string keys as the document of its entries, and any other Map as itself alone', () => {
		const at = (value: unknown) => parseProjection({ items: { $elemMatch: { a: value } }, name: 1 });
		const first = at(new Map([['b', 1]]));

		assert.equal(mergeProjections(first, at({ b: 1 })), first);
		assert.throws(() => mergeProjections(at(new Map([[1, 'q']])), at({ 1: 'q' })), { code: 'TransformRefused' });
		assert.equal(isSameSent(new Map([['b', undefined]]), { b: null }), true);
		assert.equal(isSameSent(new Map([[1, 'q']]), { 1: 'q' }), false);
	});
});
