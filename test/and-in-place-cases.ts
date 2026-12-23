/**
 * Cases for `replaceClauses`' meaning, shared by the in-memory spec and the mongod one: an object, placed where a
 * filter object sits (the root, a logical arm, an element filter in each form), holding clauses each replaced by
 * filters ANDed in, a list of clauses, one clause, or nothing, and a clause dropped from an `$and` arm it holds. What it
 * should match is written by hand: `{ $and: [the object without them, ...the filters, the clauses] }` in its place.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';

import type { AndedFilters, FilterClause, FilterTree } from '../src/clauses/index.js';

import { isClauseError, parseFilter, pathMatcher, replaceClauses, serialize } from '../src/clauses/index.js';
import { arbFilter, isSameClause } from '../src/testing/index.js';

/** One case: the object, where it sits, and what replaces each clause. */
export interface AndCase {
	/** Whether a clause in an arm of the object's `$and` is dropped (`null`) too. */
	readonly dropInAnd: boolean,
	/** Whether the object keeps a clause of its own, so it is never left empty. */
	readonly keep: boolean,
	readonly other: Raw,
	readonly place: Place,
	readonly raw: Raw,
	readonly returns: readonly Return[]
}

/** A case built: the filter given, the paths replaced and what replaces each, and the filter it should match as. */
export interface BuiltCase {
	readonly expected: Raw,
	readonly given: Raw,
	/**
	 * What the emptied-arm rule does where the object, or an arm holding it, sits in `$or` or `$nor` and the walk left it
	 * matching every row (no clause, or only `$and`s and `$or`s of such arms): it drops the `$or` (`drops`), which then
	 * matches every row, and refuses the `$nor` (`refuses`); otherwise `none`. A `{}` beside it, which the walk took
	 * nothing from, stays as it was.
	 */
	readonly guard: 'drops' | 'none' | 'refuses',
	readonly paths: readonly string[],
	replace(path: string): AndedFilters | FilterClause | null | readonly FilterClause[]
}

/** Where the object sits: the filter holding it there, and what its clauses' paths start with. */
export interface Place {
	/** What the emptied-arm rule does there, the object emptied or not, beside `other`, an arm the walk took nothing from. */
	guard(isEmptied: boolean, other: Raw): BuiltCase['guard'],
	readonly name: string,
	/** What a clause's path from the root starts with: the array an element filter reads, or nothing. */
	readonly prefix: string,
	wrap(object: Raw, other: Raw): Raw
}

export type Raw = Record<string, unknown>;

/** What one clause is replaced by. */
export type Return =
	| { readonly filters: readonly Raw[], readonly kind: 'and' }
	| { readonly kind: 'clause' | 'list', readonly values: readonly unknown[] }
	| { readonly kind: 'null' };

const MARKER = 'zM';
const DROPPED = 'zDropped';
const KEPT = 'zKept';

const otherArm = { zOther: 1 };
const never = (): BuiltCase['guard'] => 'none';

export const PLACES: readonly Place[] = [
	{ guard: never, name: 'the root', prefix: '', wrap: object => object },
	{ guard: isEmptied => (isEmptied ? 'drops' : 'none'), name: 'an $or arm', prefix: '', wrap: (object, other) => ({ $or: [object, other] }) },
	{ guard: isEmptied => (isEmptied ? 'refuses' : 'none'), name: 'a $nor arm', prefix: '', wrap: (object, other) => ({ $nor: [object, other] }) },
	{ guard: never, name: 'an $and arm', prefix: '', wrap: (object, other) => ({ $and: [object, other] }) },
	// Nested: the $or dropped empties the $nor's arm; the $and left holding only `other` empties the $or's where `other` matches every row.
	{ guard: isEmptied => (isEmptied ? 'refuses' : 'none'), name: 'an $or arm in a $nor arm', prefix: '', wrap: (object, other) => ({ $nor: [{ $or: [object, other] }] }) },
	{ guard: (isEmptied, other) => (isEmptied && isVacuous(other) ? 'drops' : 'none'), name: 'an $and arm in an $or arm', prefix: '', wrap: (object, other) => ({ $or: [{ $and: [object, other] }, otherArm] }) },
	{ guard: isEmptied => (isEmptied ? 'refuses' : 'none'), name: 'a $nor arm in an $and arm', prefix: '', wrap: (object, other) => ({ $and: [{ $nor: [object, other] }, otherArm] }) },
	{ guard: never, name: 'an $elemMatch', prefix: 'lines.', wrap: object => ({ lines: { $elemMatch: object } }) },
	{ guard: never, name: '$not of an $elemMatch', prefix: 'lines.', wrap: object => ({ lines: { $not: { $elemMatch: object } } }) },
	{ guard: never, name: 'an $all of $elemMatch', prefix: 'lines.', wrap: object => ({ lines: { $all: [{ $elemMatch: object }] } }) }
];

/** `run()`, or `undefined` where it refuses (with a ClauseError, never anything else). */
export function accepted<T>(run: () => T): T | undefined {
	try {
		return run();
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return undefined;
	}
}

/**
 * The cases, drawn from `arbFilter(options)`. With `canEmpty`, `keep` is drawn too, and empty objects, `{}` beside
 * them and `{ and: [{}] }` come often: an object the transform may leave empty, where the emptied-arm rule acts.
 */
export function arbAndCase(options: Parameters<typeof arbFilter>[0] = {}, canEmpty = false): fc.Arbitrary<AndCase> {
	const drawn = arbFilter(options).filter(raw => !JSON.stringify(raw).includes('"zM') && accepted(() => parseFilter(raw)) !== undefined);
	// Half of them hold an $and, beside whatever else they hold: $or, $nor, $expr, the operators; its arms {} too, which
	// a walk taking the arm dropped beside them leaves as they were.
	const filters = fc.tuple(drawn, fc.array(fc.oneof({ arbitrary: drawn, weight: 3 }, { arbitrary: fc.constant<Raw>({}), weight: 1 }), { maxLength: 2, minLength: 1 }), fc.boolean())
		.map(([raw, arms, hasAnd]): Raw => (hasAnd ? { ...raw, $and: arms } : raw))
		.filter(raw => accepted(() => parseFilter(raw)) !== undefined);
	const translations = fc.array(fc.oneof(
		filters,
		fc.constantFrom<Raw>({}, { $expr: { $gt: ['$total', 1] } }, { $and: [{ qty: 1 }], code: 'x' }, { $expr: { $lt: ['$qty', 2] }, $or: [{ name: 'a' }, { total: { $gt: 1 } }] })
	), { maxLength: 3 });
	const value = fc.constantFrom<unknown>(1, 'a', [1, 2], { name: 'a' }, { $gt: 1 }, { $in: [1, 'a'] });
	const returned: fc.Arbitrary<Return> = fc.oneof(
		{ arbitrary: translations.map(filters => ({ filters, kind: 'and' as const })), weight: 4 },
		{ arbitrary: fc.constant({ filters: [{}], kind: 'and' as const }), weight: canEmpty ? 3 : 0 },
		fc.array(value, { maxLength: 2, minLength: 1 }).map(values => ({ kind: 'list' as const, values })),
		value.map(each => ({ kind: 'clause' as const, values: [each] })),
		fc.constant({ kind: 'null' as const })
	);

	return fc.record({
		dropInAnd: fc.boolean(),
		keep: canEmpty ? fc.boolean() : fc.constant(true),
		// {} beside the object too: an arm the transform never touched.
		other: fc.oneof({ arbitrary: filters, weight: 4 }, { arbitrary: fc.constant({}), weight: canEmpty ? 4 : 1 }),
		place: fc.constantFrom(...PLACES),
		raw: fc.oneof({ arbitrary: filters, weight: 4 }, { arbitrary: fc.constant({}), weight: canEmpty ? 4 : 1 }),
		returns: fc.array(returned, { maxLength: 3, minLength: 1 })
	}).filter(each => accepted(() => parseFilter(built(each).given)) !== undefined);
}

/**
 * Asserts `result` (`undefined` where refused) is what `each` should give: refused where the `{ $and }` written by hand
 * is, or where the emptied-arm rule refuses; otherwise matching what that `{ $and }` matches, or every row where the rule
 * drops the `$or`.
 */
export function assertMeaning(each: BuiltCase, result: Raw | undefined): void {
	const isRefused = isRefusedCase(each);

	assert.equal(result === undefined, isRefused, `${JSON.stringify(each.given)}: ${result ? 'given' : 'refused'}, the $and of them ${isRefused ? 'refused' : 'taken'}`);
	if (!result) return;
	if (each.guard === 'drops') assert.deepEqual(result, {}, `${JSON.stringify(each.given)}: the $or dropped, every row matched`);
	else assert.ok(isSameMeaning(result, each.expected), `${JSON.stringify(result)} for ${JSON.stringify(each.expected)}`);
	parseFilter(result);
}

/** The case's filter, the replacements, and what it should match as. */
export function built({ dropInAnd, keep, other, place, raw, returns }: AndCase): BuiltCase {
	const object: Raw = { ...raw };
	const added: Raw[] = [];
	const clauses: Raw = {};
	const byKey = new Map<string, Return>();

	returns.forEach((each, index) => {
		const key = `${MARKER}${index}`;

		object[key] = index;
		byKey.set(key, each);
		if (each.kind === 'and') added.push(...each.filters);
		if (each.kind === 'clause' || each.kind === 'list') each.values.forEach((value, at) => (clauses[`${key}r${at}`] = value));
	});
	if (keep) object[KEPT] = 1;

	const own = (raw['$and'] ?? []) as Raw[];

	if (dropInAnd) object['$and'] = [...own, { [DROPPED]: 1 }];

	const left: Raw = { ...raw, ...(keep && { [KEPT]: 1 }) };
	// What the object holds after: its own keys and $and arms, the one dropped from it gone, what replaced its clauses
	// and the filters ANDed in. It always held a clause the walk took: matching every row after, it is emptied.
	const keys = Object.fromEntries(Object.entries(left).filter(([key]) => key !== '$and'));
	const andArms = [...own, ...added.filter(filter => Object.keys(filter).length > 0)];
	const after: Raw = { ...keys, ...clauses, ...(andArms.length > 0 && { $and: andArms }) };
	const inner = { $and: [left, ...added, ...(Object.keys(clauses).length > 0 ? [clauses] : [])] };
	const paths = [...byKey.keys(), ...(dropInAnd ? [DROPPED] : [])].map(key => `${place.prefix}${key}`);

	return {
		expected: place.wrap(inner, other),
		given: place.wrap(object, other),
		guard: place.guard(isVacuous(after), other),
		paths,
		replace: (path) => {
			const key = path.slice(place.prefix.length);
			const each = byKey.get(key);

			if (!each || each.kind === 'null') return null;
			if (each.kind === 'and') return { and: each.filters.map(filter => parseFilter(filter)) };

			const list = each.values.map((value, at) => parseFilter({ [`${key}r${at}`]: value }).clauses[0]!);

			return each.kind === 'clause' ? list[0]! : list;
		}
	};
}

/**
 * A canonical form of `raw` for comparing meanings: each object as the sorted list of its conjuncts (an `$and` read as
 * its arms', `{}` as none), every value inside canonical too. Two filters of one form match the same rows.
 */
export function canonical(raw: unknown): unknown {
	if (Array.isArray(raw)) return raw.map(canonical);
	if (raw === null || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) return raw;

	const conjuncts = (object: Raw): [string, unknown][] => Object.entries(object).flatMap(([key, value]): [string, unknown][] => (key === '$and' ? (value as Raw[]).flatMap(conjuncts) : [[key, canonical(value)]]));

	return ['conjuncts', ...conjuncts(raw as Raw).map(entry => [textOf(entry), entry] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, entry]) => entry)];
}

/** `given` changed in one call, or one call per path in `order`; `undefined` where refused. */
export function changed(built: BuiltCase, order?: readonly number[]): Raw | undefined {
	return accepted(() => {
		let tree: FilterTree = parseFilter(built.given);

		for (const paths of order ? order.map(at => [built.paths[at]!]) : [built.paths]) tree = replaceClauses(tree, pathMatcher(paths), (_, site) => built.replace(site.path!.raw));

		return serialize(tree) as Raw;
	});
}

/**
 * Whether `each` is refused: where the emptied-arm rule refuses the `$nor`; where the `{ $and }` written by hand is,
 * but for the planner's rules where the rule drops the `$or` (what the planner would refuse goes with it).
 */
export function isRefusedCase(each: BuiltCase): boolean {
	if (each.guard === 'refuses') return true;

	try {
		parseFilter(each.expected);
		return false;
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return each.guard === 'none' || error.code !== 'RefusedPlan';
	}
}

/** Whether `a` and `b` match the same rows by their canonical forms. */
export function isSameMeaning(a: unknown, b: unknown): boolean {
	return isSameClause(canonical(a), canonical(b));
}

/** Whether `raw` matches every row by its shape: no key, or only `$and`s and `$or`s whose every arm does. */
export function isVacuous(raw: Raw): boolean {
	return Object.entries(raw).every(([key, value]) => (key === '$and' || key === '$or') && Array.isArray(value) && (value as Raw[]).every(isVacuous));
}

function textOf(value: unknown): string {
	return JSON.stringify(value, (_, item: unknown) => (typeof item === 'bigint' ? `${item}n` : item instanceof RegExp ? String(item) : item));
}
