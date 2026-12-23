import * as fc from 'fast-check';

import { cloneClause, isSameClause } from './clone.js';

/**
 * A known difference, by name: whether it explains `run`. Each entry must explain at least one input of a run, so a
 * difference fixed stays listed no longer than its fix.
 */
export type AllowedDifference<TInput> = (run: DifferentialCase<TInput>) => boolean;

/** One input both functions ran on, and what each did. */
export interface DifferentialCase<TInput> {
	input: TInput,
	new: Outcome,
	old: Outcome
}

export interface DifferentialOptions<TInput> {
	allow?: Readonly<Record<string, AllowedDifference<TInput>>>,
	/** What an error is compared by: its `code` where it has one, its message otherwise. */
	errorKey?: (error: unknown) => unknown,
	numRuns?: number,
	seed?: number
}

/** How many inputs ran, and how many each allowed difference explained. */
export interface DifferentialReport {
	allowed: Record<string, number>,
	runs: number
}

/** What compares each run and reports at the end. */
interface Judge<TInput> {
	finish(result: fc.RunDetails<[TInput]>): DifferentialReport,
	run(run: DifferentialCase<TInput>, oldInput: TInput, newInput: TInput): boolean
}

/** What one function did with one input. */
export type Outcome =
	| { error: unknown, kind: 'threw' }
	| { kind: 'returned', value: unknown };

function defaultErrorKey(error: unknown): unknown {
	if (typeof error === 'object' && error !== null && 'code' in error) return (error as { code: unknown }).code;

	return error instanceof Error ? error.message : error;
}

function describe(value: unknown): string {
	try {
		return JSON.stringify(value, (_, item: unknown) => (item instanceof RegExp ? String(item) : item));
	} catch {
		return String(value);
	}
}

function differenceOf<TInput>({ new: next, old }: DifferentialCase<TInput>, errorKey: (error: unknown) => unknown): string | undefined {
	if (old.kind !== next.kind) return old.kind === 'threw' ? 'only old threw' : 'only new threw';
	if (old.kind === 'threw' && next.kind === 'threw') return isSameClause(errorKey(old.error), errorKey(next.error)) ? undefined : 'they threw differently';
	if (old.kind === 'returned' && next.kind === 'returned') return isSameClause(old.value, next.value) ? undefined : 'they returned differently';

	return undefined;
}

/**
 * Runs `oldFn` and `newFn` on each input `arbitrary` draws, each on its own copy, and fails at the first input where
 * they differ in what they return, awaited where it is a promise (compared deeply, key order included), the error they
 * throw (by `errorKey`), or whether they changed their input, unless an `allow` entry explains the difference. Fails too
 * when an `allow` entry explains none.
 */
export async function differentialAsync<TInput>(oldFn: (input: TInput) => unknown, newFn: (input: TInput) => unknown, arbitrary: fc.Arbitrary<TInput>, options: DifferentialOptions<TInput> = {}): Promise<DifferentialReport> {
	const judge = judgeOf(options);
	const property = fc.property(arbitrary, async (input) => {
		const oldInput = cloneClause(input);
		const newInput = cloneClause(input);
		const run: DifferentialCase<TInput> = { input, new: await outcomeOf(newFn, newInput), old: await outcomeOf(oldFn, oldInput) };

		return judge.run(run, oldInput, newInput);
	});
	let report: DifferentialReport | undefined;

	// What the hook throws takes the place of fast-check's own report.
	await fc.assert(property, { numRuns: options.numRuns ?? 200, ...(options.seed !== undefined && { seed: options.seed }), plugins: [() => ({ onAllRunsComplete: details => void (report = judge.finish(details)) })] });

	return report!;
}

function judgeOf<TInput>(options: DifferentialOptions<TInput>): Judge<TInput> {
	const allow = options.allow ?? {};
	const errorKey = options.errorKey ?? defaultErrorKey;
	const report: DifferentialReport = { allowed: Object.fromEntries(Object.keys(allow).map(name => [name, 0])), runs: 0 };

	return {
		finish: (result) => {
			// The shrunk input's own message, with what reruns it.
			if (result.failed) {
				const cause = result.errorInstance instanceof Error ? result.errorInstance.message : String(result.errorInstance);

				throw new Error(`${cause} (seed ${result.seed}, path ${result.counterexamplePath ?? ''})`);
			}

			const unused = Object.entries(report.allowed).filter(([, count]) => count === 0).map(([name]) => name);

			if (unused.length > 0) throw new Error(`allowed differences that explained no input: ${unused.join(', ')}`);

			return report;
		},
		run: (run, oldInput, newInput) => {
			report.runs++;

			const difference = differenceOf(run, errorKey) ?? (isSameClause(oldInput, run.input) === isSameClause(newInput, run.input) ? undefined : 'one changed its input');

			if (difference === undefined) return true;

			const explained = Object.entries(allow).find(([, isAllowed]) => isAllowed(run));

			if (explained) {
				report.allowed[explained[0]]!++;
				return true;
			}

			throw new Error(`old and new differ (${difference}) on ${describe(run.input)}: old ${describe(run.old)}, new ${describe(run.new)}`);
		}
	};
}

async function outcomeOf<TInput>(fn: (input: TInput) => unknown, input: TInput): Promise<Outcome> {
	try {
		return { kind: 'returned', value: await fn(input) };
	} catch (error) {
		return { error, kind: 'threw' };
	}
}
