import fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { differential, differentialAsync } from './differential.js';

const NUMBERS = fc.integer({ max: 50, min: -50 });

describe('differential()', () => {
	it('passes when both agree on every input', () => {
		assert.equal(differential((n: number) => n * 2, (n: number) => n + n, NUMBERS, { numRuns: 50 }).runs, 50);
	});

	it('fails at the first input they disagree on', () => {
		assert.throws(() => differential((n: number) => Math.abs(n), (n: number) => n, NUMBERS), /old and new differ \(they returned differently\)/);
	});

	it('compares the errors they throw by code', () => {
		const refuse = (code: string) => () => {
			throw Object.assign(new Error(code), { code });
		};

		differential(refuse('A'), refuse('A'), NUMBERS, { numRuns: 10 });
		assert.throws(() => differential(refuse('A'), refuse('B'), NUMBERS, { numRuns: 10 }), /they threw differently/);
	});

	it('fails when only one changes its input', () => {
		const pushing = (list: number[]) => list.push(1);

		assert.throws(() => differential(pushing, (list: number[]) => list.length + 1, fc.array(NUMBERS)), /one changed its input/);
	});

	it('lets an allowed difference through, and fails on one that explains nothing', () => {
		const report = differential((n: number) => Math.abs(n), (n: number) => n, NUMBERS, { allow: { negatives: ({ input }) => input < 0 } });

		assert.ok(report.allowed['negatives']! > 0);
		assert.throws(() => differential((n: number) => n, (n: number) => n, NUMBERS, { allow: { fixed: () => true } }), /allowed differences that explained no input: fixed/);
	});

	it('refuses a function that returns a promise, which differentialAsync awaits', async () => {
		assert.throws(() => differential((n: number) => n, async (n: number) => n, NUMBERS, { numRuns: 5 }), /use differentialAsync/);
		assert.equal((await differentialAsync((n: number) => n * 2, async (n: number) => n + n, NUMBERS, { numRuns: 20 })).runs, 20);
		await assert.rejects(differentialAsync(async (n: number) => Math.abs(n), async (n: number) => n, NUMBERS), /they returned differently/);
	});
});
