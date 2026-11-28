import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mergeProjections, narrowProjection, parseProjection } from './index.js';
import { isSameBson, isSameSent, isSameValue } from './same-value.js';

/** Shaped as bson 7's Binary: its bytes in `buffer` up to `position`, its `sub_type`, and a `toJSON` of the bytes alone. */
class Binary {
	readonly buffer: Uint8Array;
	readonly position: number;
	readonly sub_type: number;

	constructor(bytes: readonly number[], subType: number) {
		// Room to spare past `position`, as bson's own buffer has.
		this.buffer = new Uint8Array([...bytes, 0, 0]);
		this.position = bytes.length;
		this.sub_type = subType;
	}

	toJSON(): string {
		return Buffer.from(this.buffer.subarray(0, this.position)).toString('base64');
	}
}

// A BSON class carries `_bsontype` from its prototype.
Object.defineProperty(Binary.prototype, '_bsontype', { value: 'Binary' });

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

	it('keeps a projection spec apart from one that differs only in a Binary subtype', () => {
		// Beside a kept field, so each is an inclusion.
		const at = (subType: number) => parseProjection({ items: { $elemMatch: { a: new Binary(bytes, subType) } }, name: 1 });
		const first = at(4);

		assert.equal(mergeProjections(first, at(4)), first, 'merge: one subtype');
		assert.equal(narrowProjection(first, at(4)), first, 'narrow: one subtype');
		assert.throws(() => mergeProjections(first, at(0)), { code: 'TransformRefused' }, 'merge: two subtypes');
		assert.throws(() => narrowProjection(first, at(0)), { code: 'TransformRefused' }, 'narrow: two subtypes');
	});
});
