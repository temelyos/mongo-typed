/**
 * A micro-benchmark of and(): `npx tsx --tsconfig ./tsconfig.build.json scripts/bench-and.ts`. Run it in two checkouts
 * to compare them. Each case reports the median time of one call, over batches.
 */
import type { FilterTree } from '../src/clauses/index.js';

import { and, mapValues, parseFilter, pathMatcher } from '../src/clauses/index.js';

const BATCHES = 15;
const CALLS = 20;

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);

	return sorted[Math.floor(sorted.length / 2)]!;
}

/** The median time of one `run`, in microseconds, `calls` a batch, after a warm-up batch; `call` counts every call. */
function time(name: string, calls: number, run: (call: number) => unknown): void {
	const batches: number[] = [];

	for (let batch = -1; batch < BATCHES; batch++) {
		const first = (batch + 1) * calls;
		const start = process.hrtime.bigint();

		for (let call = first; call < first + calls; call++) run(call);

		if (batch >= 0) batches.push(Number(process.hrtime.bigint() - start) / 1000 / calls);
	}

	console.log(`${name.padEnd(58)} ${median(batches).toFixed(2).padStart(10)} µs`);
}

/** An `$or` `levels` deep, each object holding `width` arms and a field. */
function nestedOr(levels: number, width: number, at = 0): Record<string, unknown> {
	if (levels === 0) return { [`f${at}`]: { $gte: at, $in: [at, at + 1] } };

	return { $or: Array.from({ length: width }, (_, arm) => nestedOr(levels - 1, width, at * width + arm)), [`g${at}`]: at };
}

const ids = Array.from({ length: 2000 }, (_, index) => `id-${index.toString().padStart(6, '0')}`);
const other = parseFilter({ status: 'open' });
const largeIn = { _id: { $in: ids } };
const orRaw = nestedOr(5, 4);
const cases: [string, Record<string, unknown>][] = [['$in of 2,000', largeIn], ['$or 5 deep, 4 arms each (1,024 leaves)', orRaw]];

for (const [name, raw] of cases) {
	const tree = parseFilter(raw);
	// A tree no and() has met yet for each call: (BATCHES + 1) batches of CALLS.
	const unmet = (BATCHES + 1) * CALLS;
	const fresh: FilterTree[] = Array.from({ length: unmet }, () => parseFilter(raw));
	const remapped: FilterTree[] = Array.from({ length: unmet }, (_, index) => mapValues(tree, pathMatcher(['_id', 'f0', 'f1']), ({ value }) => (value === ids[0] || value === 0 ? `x${index}` : value)));

	time(`${name}: and(tree, other), the same tree each call`, 200, () => and(tree, other));
	time(`${name}: and(tree, other), a tree parsed for the call`, CALLS, call => and(fresh[call]!, other));
	time(`${name}: and(tree, other), a tree a transform changed`, CALLS, call => and(remapped[call]!, other));
	time(`${name}: and(and(tree, other), changed), the same trees each call`, 200, () => and(and(tree, other), remapped[0]!));
	time(`${name}: parseFilter alone, for scale`, 20, () => parseFilter(raw));
}
