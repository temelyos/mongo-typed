/**
 * `mongo-typed/testing` on fast-check 4.0.0, the lowest version its peer range takes: the package as published, with
 * that installed in it. Pinned exactly, as later 4.x releases have parts of 5's API. Every other spec runs on 5.
 */
import type * as fc from 'fast-check';

import fc4 from 'fast-check-4';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import type * as Testing from '../src/testing/index.js';

import { parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate } from '../src/clauses/index.js';
import { buildPackage, type BuiltPackage, TSC } from './built-package.js';

/** An arbitrary of 4, typed as the 5 the source is written against. */
const NUMBERS = fc4.integer({ max: 50, min: -50 }) as unknown as fc.Arbitrary<number>;

let built: BuiltPackage | undefined;
let testing: typeof Testing;

/** What the arbitrary draws on 4's own runner. */
function drawn<T>(arbitrary: fc.Arbitrary<T>): T[] {
	return fc4.sample(arbitrary as never, { numRuns: 500, seed: 1 });
}

describe('mongo-typed/testing on fast-check 4', () => {
	before(async () => {
		built = await buildPackage({ 'fast-check': 'fast-check-4' });
		testing = await built.load('mongo-typed/testing') as unknown as typeof Testing;

		assert.match((await built.load('fast-check'))['__version'] as string, /^4\./);
	});

	after(() => built?.remove());

	it('draws clauses a parse takes, and refuses the invalid ones with their codes', () => {
		const accepted = (raws: readonly unknown[], parse: (raw: any) => unknown) => raws.filter((raw) => {
			try {
				return parse(raw) !== undefined;
			} catch {
				return false;
			}
		}).length / raws.length;

		assert.ok(accepted(drawn(testing.arbFilter()), parseFilter) >= 0.9);
		assert.ok(accepted(drawn(testing.arbUpdate()), ({ arrayFilters, update }) => parseUpdate(update, { arrayFilters })) >= 0.9);
		assert.ok(accepted(drawn(testing.arbExpression()), parseExpression) >= 0.9);
		assert.ok(accepted(drawn(testing.arbProjection()), parseProjection) >= 0.9);
		assert.ok(accepted(drawn(testing.arbDocument()), parseDocument) >= 0.9);
		assert.equal(drawn(testing.arbKeyedValue).length, 500);

		for (const { code, raw } of drawn(testing.arbInvalid()).filter(({ grammar }) => grammar === 'filter')) assert.throws(() => parseFilter(raw), { code });
	});

	it('differential() runs at once', () => {
		const { differential } = testing;
		const refuse = (code: string) => () => {
			throw Object.assign(new Error(code), { code });
		};

		assert.equal(differential((n: number) => n * 2, (n: number) => n + n, NUMBERS, { numRuns: 50 }).runs, 50);
		assert.throws(() => differential((n: number) => Math.abs(n), (n: number) => n, NUMBERS, { seed: 1 }), /returned differently\) on -1: .* \(seed 1, path \d+(:\d+)*\)$/);
		differential(refuse('A'), refuse('A'), NUMBERS, { numRuns: 10 });
		assert.throws(() => differential(refuse('A'), refuse('B'), NUMBERS, { numRuns: 10 }), /they threw differently/);
		assert.ok(differential((n: number) => Math.abs(n), (n: number) => n, NUMBERS, { allow: { negatives: ({ input }) => input < 0 } }).allowed['negatives']! > 0);
		assert.throws(() => differential((n: number) => n, (n: number) => n, NUMBERS, { allow: { fixed: () => true } }), /allowed differences that explained no input: fixed/);
		assert.throws(() => differential((n: number) => n, async (n: number) => n, NUMBERS, { numRuns: 5 }), /use differentialAsync/);
	});

	it('differentialAsync() runs as on 5', async () => {
		const { differentialAsync } = testing;

		assert.equal((await differentialAsync((n: number) => n * 2, async (n: number) => n + n, NUMBERS, { numRuns: 20 })).runs, 20);
		await assert.rejects(differentialAsync(async (n: number) => Math.abs(n), async (n: number) => n, NUMBERS, { seed: 1 }), /returned differently\) on -1: .* \(seed 1, path \d+(:\d+)*\)$/);
	});

	it('its declarations take and give 4\'s arbitraries', () => {
		const { dir } = built!;

		writeFileSync(join(dir, 'consumer.ts'), [
			'import fc from \'fast-check\';',
			'import { arbFilter, differential, type DifferentialReport } from \'mongo-typed/testing\';',
			'',
			'export const filters: fc.Arbitrary<Record<string, unknown>> = arbFilter({ values: fc.integer() });',
			'export const report: DifferentialReport = differential((n: number) => n, n => n, fc.integer());',
			'export const isAny: 0 extends 1 & typeof filters ? true : false = false;',
			''
		].join('\n'));

		writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'Node16', noEmit: true, skipLibCheck: false, strict: true, target: 'ES2022', types: [] }, files: ['consumer.ts'] }));

		const { status, stdout } = spawnSync(process.execPath, [TSC, '--project', dir], { encoding: 'utf8' });

		assert.equal(status, 0, stdout);
	});
});
