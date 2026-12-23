import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { differential, differentialAsync } from './differential.js';

const NUMBERS = fc.integer({ max: 50, min: -50 });

describe('differentialAsync()', () => {
	it('passes when both agree on every input', async () => {
		assert.equal((await differentialAsync((n: number) => n * 2, (n: number) => n + n, NUMBERS, { numRuns: 50 })).runs, 50);
	});

	it('fails at the first input they disagree on', async () => {
		await assert.rejects(differentialAsync((n: number) => Math.abs(n), (n: number) => n, NUMBERS), /old and new differ \(they returned differently\)/);
	});

	it('compares the errors they throw by code', async () => {
		const refuse = (code: string) => () => {
			throw Object.assign(new Error(code), { code });
		};

		await differentialAsync(refuse('A'), refuse('A'), NUMBERS, { numRuns: 10 });
		await assert.rejects(differentialAsync(refuse('A'), refuse('B'), NUMBERS, { numRuns: 10 }), /they threw differently/);
	});

	it('fails when only one changes its input', async () => {
		const pushing = (list: number[]) => list.push(1);

		await assert.rejects(differentialAsync(pushing, (list: number[]) => list.length + 1, fc.array(NUMBERS)), /one changed its input/);
	});

	it('lets an allowed difference through, and fails on one that explains nothing', async () => {
		const report = await differentialAsync((n: number) => Math.abs(n), (n: number) => n, NUMBERS, { allow: { negatives: ({ input }) => input < 0 } });

		assert.ok(report.allowed['negatives']! > 0);
		await assert.rejects(differentialAsync((n: number) => n, (n: number) => n, NUMBERS, { allow: { fixed: () => true } }), /allowed differences that explained no input: fixed/);
	});

	it('awaits a function that returns a promise', async () => {
		assert.equal((await differentialAsync((n: number) => n * 2, async (n: number) => n + n, NUMBERS, { numRuns: 20 })).runs, 20);
		await assert.rejects(differentialAsync(async (n: number) => Math.abs(n), async (n: number) => n, NUMBERS), /they returned differently/);
	});

	it('tells the shrunk input, with the seed and path that rerun it', async () => {
		await assert.rejects(differentialAsync((n: number) => Math.abs(n), (n: number) => n, NUMBERS, { seed: 1 }), /returned differently\) on -1: .* \(seed 1, path \d+(:\d+)*\)$/);
	});
});

describe('differential() on fast-check 5', () => {
	it('throws, naming differentialAsync, as 5 runs no property synchronously', () => {
		assert.throws(() => differential((n: number) => n, (n: number) => n, NUMBERS), /needs fast-check 4.*use differentialAsync\(\)/);
	});
});
