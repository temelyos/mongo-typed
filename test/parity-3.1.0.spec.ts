/**
 * 3.3.0 against 3.1.0 (its transforms vendored in reference/filters-3.1.0.ts), without `{ and }`: `replaceClauses` and
 * `withoutOperator` mean what 3.1.0 meant everywhere, by a meaning written by hand (the filter with each clause
 * replaced in its place, an `$or` with an arm matching every row matching every row, a `$nor` with one matching none).
 * They give 3.1.0's result and refusal, but where the two emptied-arm rules, each walked by hand, part: 3.1.0 counted an
 * untouched `{}` arm beside a changed one as emptied, and a changed arm left holding only untouched `$and`s or `$or`s
 * of such arms (directly, or through `$and`s it changed) as a clause left; 3.3.0 keeps the first and empties the second.
 * There the result is 3.3.0's rule walked by hand, exactly.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FieldClause, FilterClause } from '../src/clauses/index.js';
import type { DifferentialCase } from '../src/testing/index.js';

import { parseFilter, pathMatcher, replaceClauses, serialize, withoutOperator } from '../src/clauses/index.js';
import { arbFilter, differentialAsync, isSameClause } from '../src/testing/index.js';
import { arbAndCase, built, isVacuous } from './and-in-place-cases.js';
import { replaceClauses as replaceClauses310, withoutFilterOperator as withoutOperator310 } from './reference/filters-3.1.0.js';

const NUM_RUNS = 600;
const OPERATORS = ['$comment', '$expr', '$jsonSchema', '$where'];
const NONE = 'matches no row';
const logicalOps = new Set(['$and', '$nor', '$or']);
/** The `$`-prefixed keys a filter's object holds, by which an element match reads as a filter rather than a condition. */
const filterKeys = new Set(['$and', '$comment', '$expr', '$jsonSchema', '$nor', '$or', '$sampleRate', '$text', '$where']);

/** What a walk does with a clause, by its key: keeps it (and walks into it), drops it, or puts these keys in its place. */
type Change = (key: string) => 'drop' | 'keep' | Raw;

/** Where each transform changes: the clauses it replaces or drops, by key, and `$`-prefixed ones it drops. */
interface Changes {
	/** An `$or` arm emptied: the `$or` dropped (`replaceClauses`) or refused (`withoutOperator`). */
	readonly emptiedOr: 'drop' | 'refuse',
	readonly field: Change,
	readonly operator: (key: string) => boolean
}

/** What a walk by hand gives: the filter, or a refusal by the emptied-arm rule. */
const REFUSED = 'refused by the emptied-arm rule';

type Raw = Record<string, unknown>;

/** The element filters a field's `value` holds, which a walk reads: `$elemMatch` of fields, under `$not` and in `$all` too. */
function elementFilters(value: unknown): Raw[] {
	if (!isPlain(value)) return [];

	const matched = (match: unknown) => (isFilter(match) ? [match] : []);

	return [
		...matched(value['$elemMatch']),
		...(isPlain(value['$not']) ? matched(value['$not']['$elemMatch']) : []),
		...(Array.isArray(value['$all']) ? (value['$all'] as unknown[]).flatMap(item => (isPlain(item) ? matched(item['$elemMatch']) : [])) : [])
	];
}

function hashOf(text: string, seed: number): number {
	let hash = seed;

	for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) | 0;

	return hash;
}

/** Whether an element match's `value` reads as a filter of the element's fields, not a condition on the element. */
function isFilter(value: unknown): value is Raw {
	if (!isPlain(value)) return false;

	const [first] = Object.keys(value);

	// `{}` too: an element filter the walk left empty stays one, of no clause.
	return first === undefined || !first.startsWith('$') || filterKeys.has(first);
}

function isPlain(value: unknown): value is Raw {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * The run's new result, asserted to mean what the filter changed by hand means; and whether the run is one the rule
 * now reads apart from 3.1.0, where only the meaning is compared.
 */
function judged<TInput>(changesOf: (input: NoInfer<TInput>) => Changes, rawOf: (input: NoInfer<TInput>) => Raw, counts: Record<string, number>): (run: DifferentialCase<TInput>) => boolean {
	return (run) => {
		const changes = changesOf(run.input);
		const raw = rawOf(run.input);
		const expected = meaning(replacedByHand(raw, changes));

		for (const outcome of [run.new, run.old]) {
			if (outcome.kind === 'returned') assert.ok(isSameClause(meaning(outcome.value as Raw), expected), `${JSON.stringify(raw)} gave ${JSON.stringify(outcome.value)}, meaning ${textOf(meaning(outcome.value as Raw))} for ${textOf(expected)} (${run.old === outcome ? '3.1.0' : '3.3.0'})`);
		}

		const byNew = walkedByHand(raw, changes, 'new');
		const isApart = !isSameClause(walkedByHand(raw, changes, 'old'), byNew);

		// Where they part, 3.3.0 gives its rule's result exactly, or its refusal; but for a parse's own refusals.
		if (isApart && run.new.kind === 'returned') assert.ok(isSameClause(run.new.value, byNew), `${JSON.stringify(raw)} gave ${JSON.stringify(run.new.value)}, by hand ${JSON.stringify(byNew)}`);
		if (isApart && run.new.kind === 'threw' && (run.new.error as { code?: unknown }).code === 'TransformRefused') assert.equal(byNew, REFUSED, `${JSON.stringify(raw)} refused, by hand ${JSON.stringify(byNew)}`);
		if (isApart) {
			const how = run.old.kind === 'threw' ? 'refused by 3.1.0 only' : run.new.kind === 'threw' ? 'refused by 3.3.0 only' : 'shaped apart';

			counts[how] = (counts[how] ?? 0) + 1;
		}

		return isApart;
	};
}

/**
 * What `raw` matches, as a form two filters share where they match the same rows: its conjuncts, sorted, an `$and` read
 * as its arms', an `$or` holding an arm that matches every row read as none, a `$nor` holding one as matching no row.
 */
function meaning(raw: Raw): readonly unknown[] | typeof NONE {
	const terms: unknown[] = [];

	for (const [key, value] of Object.entries(raw)) {
		if (logicalOps.has(key)) {
			const arms = (value as Raw[]).map(meaning);
			const isAll = (arm: unknown) => Array.isArray(arm) && arm.length === 0;

			if (key === '$and') {
				if (arms.includes(NONE)) return NONE;
				terms.push(...arms.flat());
			} else if (key === '$or') {
				if (arms.some(isAll)) continue;

				const live = arms.filter(arm => arm !== NONE);

				if (live.length === 0) return NONE;
				terms.push(['$or', sorted(live)]);
			} else {
				if (arms.some(isAll)) return NONE;
				terms.push(['$nor', sorted(arms.filter(arm => arm !== NONE))]);
			}
			continue;
		}
		terms.push([key, valueMeaning(value)]);
	}

	return sorted(terms);
}

/** The 3.1.0 `replaceClauses` replacement drawn from `seed`, as raw keys: kept, dropped, one clause or two. */
function rawReplacing(seed: number): Change {
	return (key) => {
		switch (Math.abs(hashOf(key, seed)) % 4) {
			case 0: return 'keep';
			case 1: return 'drop';
			case 2: return { [`${key}R`]: 1 };
			default: return { [`${key}R`]: 1, [`${key}S`]: [2] };
		}
	};
}

/** `raw` with each clause changed in its place, by hand, through logical arms and the element filters of what it keeps. */
function replacedByHand(raw: Raw, changes: Changes): Raw {
	const result: Raw = {};

	for (const [key, value] of Object.entries(raw)) {
		if (logicalOps.has(key)) {
			result[key] = (value as Raw[]).map(arm => replacedByHand(arm, changes));
		} else if (key.startsWith('$')) {
			if (!changes.operator(key)) result[key] = value;
		} else {
			const change = changes.field(key);

			if (change === 'keep') result[key] = withElementFilters(value, filter => replacedByHand(filter, changes));
			else if (change !== 'drop') Object.assign(result, change);
		}
	}

	return result;
}

/** The replacement drawn from `seed` for `clause`: kept, dropped, one clause or two. */
function replacing(seed: number): (clause: FieldClause) => FilterClause | null | readonly FilterClause[] | undefined {
	const change = rawReplacing(seed);

	return (clause) => {
		const replaced = change(clause.path.raw);

		if (replaced === 'keep') return undefined;
		if (replaced === 'drop') return null;

		const clauses = Object.entries(replaced).map(([key, value]) => parseFilter({ [key]: value }).clauses[0]!);

		return clauses.length === 1 ? clauses[0]! : clauses;
	};
}

function sorted(items: readonly unknown[]): unknown[] {
	return [...items].sort((a, b) => (textOf(a) < textOf(b) ? -1 : textOf(a) > textOf(b) ? 1 : 0));
}

function textOf(value: unknown): string {
	return JSON.stringify(value, (_, item: unknown) => (typeof item === 'bigint' ? `${item}n` : item instanceof RegExp ? String(item) : item));
}

/** Whether `raw` holds a clause `changes` reaches: one it drops or replaces, at any depth a walk reads. */
function touches(raw: Raw, changes: Changes): boolean {
	return Object.entries(raw).some(([key, value]) => {
		if (logicalOps.has(key)) return (value as Raw[]).some(arm => touches(arm, changes));
		if (key.startsWith('$')) return changes.operator(key);

		return changes.field(key) !== 'keep' || elementFilters(value).some(filter => touches(filter, changes));
	});
}

/** A field's value, its element filters read as filters. */
function valueMeaning(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(valueMeaning);
	if (!isPlain(value)) return value;

	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === '$elemMatch' && isFilter(item) ? meaning(item) : valueMeaning(item)]));
}

/**
 * `raw` walked by hand as the transform walks it, under 3.1.0's emptied-arm rule (`old`: an arm left with no clause is
 * emptied, the walk having changed any arm of its logical) or 3.3.0's (`new`: an arm the walk changed that is left
 * matching every row by its shape). Each clause changed in its place, element filters walked, an element filter left
 * empty kept as `{}`.
 */
function walkedByHand(raw: Raw, changes: Changes, rule: 'new' | 'old'): Raw | typeof REFUSED {
	const walk = (object: Raw): Raw => {
		const result: Raw = {};

		for (const [key, value] of Object.entries(object)) {
			if (logicalOps.has(key)) {
				const arms = value as Raw[];
				const changed = arms.map(arm => touches(arm, changes));

				if (!changed.includes(true)) {
					result[key] = value;
					continue;
				}

				const walked = arms.map(walk);
				const isEmptied = walked.map((arm, index) => (rule === 'old' ? Object.keys(arm).length === 0 : changed[index]! && isVacuous(arm)));

				if (isEmptied.includes(true)) {
					if (key === '$nor' || (key === '$or' && changes.emptiedOr === 'refuse')) throw new Error(REFUSED);
					if (key === '$or') continue;
				}

				const left = walked.filter((_, index) => !isEmptied[index]);

				if (left.length > 0) result[key] = left;
			} else if (key.startsWith('$')) {
				if (!changes.operator(key)) result[key] = value;
			} else {
				const change = changes.field(key);

				if (change === 'keep') result[key] = withElementFilters(value, walk);
				else if (change !== 'drop') Object.assign(result, change);
			}
		}

		return result;
	};

	try {
		return walk(raw);
	} catch (error) {
		if ((error as Error).message === REFUSED) return REFUSED;
		throw error;
	}
}

/** `value` with each element filter it holds put through `map`. */
function withElementFilters(value: unknown, map: (filter: Raw) => Raw): unknown {
	if (!isPlain(value)) return value;

	const mapped = (match: unknown) => (isFilter(match) ? map(match) : match);
	const result: Raw = { ...value };

	if ('$elemMatch' in value) result['$elemMatch'] = mapped(value['$elemMatch']);
	if (isPlain(value['$not']) && '$elemMatch' in value['$not']) result['$not'] = { ...value['$not'], $elemMatch: mapped(value['$not']['$elemMatch']) };
	if (Array.isArray(value['$all'])) result['$all'] = (value['$all'] as unknown[]).map(item => (isPlain(item) && '$elemMatch' in item ? { ...item, $elemMatch: mapped(item['$elemMatch']) } : item));

	return result;
}

/** `raw` with a `{}` arm added to some of its `$and`, `$or` and `$nor`s, by `seed`, nested ones too. */
function withEmptyArms(raw: Raw, seed: number): Raw {
	return Object.fromEntries(Object.entries(raw).map(([key, value]) => {
		if (!logicalOps.has(key) || !Array.isArray(value)) return [key, value];

		const arms = (value as Raw[]).map(arm => withEmptyArms(arm, seed + 1));

		return [key, hashOf(JSON.stringify(arms), seed) % 2 === 0 ? [...arms, {}] : arms];
	}));
}

const filters = fc.tuple(arbFilter(), fc.integer()).map(([raw, seed]) => ({ raw: withEmptyArms(raw, seed), seed }))
	.filter(({ raw }) => {
		try {
			parseFilter(raw);
			return true;
		} catch {
			return false;
		}
	});

/** An operator `withoutOperator` takes, in an arm beside a `{}` one, under `$and`, `$or` or `$nor`, nested or not. */
const withOperatorBeside = fc.tuple(
	filters,
	fc.constantFrom<Raw>({ $comment: 'c' }, { $expr: { $gt: ['$total', 1] } }),
	fc.constantFrom('$and', '$nor', '$or'),
	fc.constantFrom<((arm: Raw) => Raw)>(arm => arm, arm => ({ $or: [arm, { code: 'x' }] }), arm => ({ $and: [arm, { code: 'x' }] }))
).map(([{ raw }, operator, op, nest]): Raw => nest({ [op]: [{ ...raw, ...operator }, {}] })).filter((raw) => {
	try {
		parseFilter(raw);
		return true;
	} catch {
		return false;
	}
});

const UNTOUCHED = 'where the emptied-arm rules part: an untouched {} arm beside a changed arm, or a changed arm left holding only untouched $and/$or of such arms';

/** The new function, its result's meaning checked on every run it returns on. */
function meant<TInput>(run: (input: TInput) => Raw, changesOf: (input: NoInfer<TInput>) => Changes, rawOf: (input: NoInfer<TInput>) => Raw): (input: TInput) => Raw {
	return (input) => {
		const result = run(input);

		assert.ok(isSameClause(meaning(result), meaning(replacedByHand(rawOf(input), changesOf(input)))), `${JSON.stringify(rawOf(input))} gave ${JSON.stringify(result)}, meaning ${textOf(meaning(result))} for ${textOf(meaning(replacedByHand(rawOf(input), changesOf(input))))}`);

		return result;
	};
}

describe('3.3.0 without { and } means what 3.1.0 meant, and gives what it gave but where an untouched {} arm sits beside a changed one', () => {
	it('locates a changed arm left holding only an untouched $and of {}, through an $and it changed', () => {
		// Seed -1859981515 of the place cases: 3.1.0 keeps the $or's arm, which still holds a clause; 3.3.0 empties it.
		const raw = { $or: [{ $and: [{ zM0: 0 }, { $and: [{}] }] }, { zOther: 1 }] };
		const changes: Changes = { emptiedOr: 'drop', field: key => (key === 'zM0' ? 'drop' : 'keep'), operator: () => false };
		const drop = () => null;

		assert.deepEqual(serialize(replaceClauses310(parseFilter(raw), pathMatcher(['zM0']), drop)), { $or: [{ $and: [{ $and: [{}] }] }, { zOther: 1 }] });
		assert.deepEqual(serialize(replaceClauses(parseFilter(raw), pathMatcher(['zM0']), drop)), {});
		assert.deepEqual(walkedByHand(raw, changes, 'old'), { $or: [{ $and: [{ $and: [{}] }] }, { zOther: 1 }] });
		assert.deepEqual(walkedByHand(raw, changes, 'new'), {});
		assert.ok(isSameClause(meaning({}), meaning(replacedByHand(raw, changes))));
	});

	it('replaceClauses dropping, keeping and replacing drawn clauses, {} arms beside them', async (context) => {
		const changesOf = ({ seed }: { seed: number }): Changes => ({ emptiedOr: 'drop', field: rawReplacing(seed), operator: () => false });
		const rawOf = ({ raw }: { raw: Raw }) => raw;
		const counts: Record<string, number> = {};
		const report = await differentialAsync(
			({ raw, seed }: { raw: Raw, seed: number }) => serialize(replaceClauses310(parseFilter(raw), () => true, replacing(seed))),
			meant(({ raw, seed }: { raw: Raw, seed: number }) => serialize(replaceClauses(parseFilter(raw), () => true, replacing(seed))) as Raw, changesOf, rawOf),
			filters,
			{ allow: { [UNTOUCHED]: judged(changesOf, rawOf, counts) }, numRuns: NUM_RUNS }
		);

		context.diagnostic(`${JSON.stringify(report.allowed)}: ${JSON.stringify(counts)}`);
		assert.equal(report.runs, NUM_RUNS);
	});

	it('replaceClauses on objects in every place a filter object sits, left empty or not, {} beside them', async (context) => {
		// The cases of the { and } specs, each { and } turned to null: what 3.1.0 could be asked.
		const cases = arbAndCase({}, true).map(drawn => ({ ...drawn, returns: drawn.returns.map(each => (each.kind === 'and' ? { kind: 'null' as const } : each)) }));
		const run = (transform: typeof replaceClauses310) => (drawn: Parameters<typeof built>[0]) => {
			const each = built(drawn);

			return serialize(transform(parseFilter(each.given), pathMatcher(each.paths), (_, site) => each.replace(site.path!.raw) as FilterClause | null | readonly FilterClause[])) as Raw;
		};
		const changesOf = (drawn: Parameters<typeof built>[0]): Changes => ({
			emptiedOr: 'drop',
			field: (key) => {
				if (key === 'zDropped') return 'drop';

				const at = /^zM(\d+)$/.exec(key);
				const returned = at ? drawn.returns[Number(at[1])] : undefined;

				if (!returned) return 'keep';
				if (returned.kind === 'clause' || returned.kind === 'list') return Object.fromEntries(returned.values.map((value, index) => [`${key}r${index}`, value]));

				return 'drop';
			},
			operator: () => false
		});
		const rawOf = (drawn: Parameters<typeof built>[0]) => built(drawn).given;
		const counts: Record<string, number> = {};
		const report = await differentialAsync(run(replaceClauses310), meant(run(replaceClauses), changesOf, rawOf), cases, { allow: { [UNTOUCHED]: judged(changesOf, rawOf, counts) }, numRuns: NUM_RUNS });

		context.diagnostic(`${JSON.stringify(report.allowed)}: ${JSON.stringify(counts)}`);
		assert.equal(report.runs, NUM_RUNS);
	});

	it('withoutOperator, {} arms beside what it removes', async (context) => {
		const changesOf = ({ ops }: { ops: string[] }): Changes => ({ emptiedOr: 'refuse', field: () => 'keep', operator: key => ops.includes(key) });
		const rawOf = ({ raw }: { raw: Raw }) => raw;
		const counts: Record<string, number> = {};
		const report = await differentialAsync(
			({ ops, raw }: { ops: string[], raw: Raw }) => serialize(withoutOperator310(parseFilter(raw), new Set(ops))),
			meant(({ ops, raw }: { ops: string[], raw: Raw }) => serialize(withoutOperator(parseFilter(raw), ops)) as Raw, changesOf, rawOf),
			fc.record({ ops: fc.subarray(OPERATORS, { minLength: 1 }), raw: fc.oneof(filters.map(({ raw }) => raw), withOperatorBeside) }),
			{ allow: { [UNTOUCHED]: judged(changesOf, rawOf, counts) }, numRuns: NUM_RUNS }
		);

		context.diagnostic(`${JSON.stringify(report.allowed)}: ${JSON.stringify(counts)}`);
		assert.equal(report.runs, NUM_RUNS);
	});
});
