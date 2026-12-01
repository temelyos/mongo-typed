import type { FieldPath } from '../path.js';
import type { ValueTake } from '../sites.js';

import { ClauseError } from '../errors.js';
import { described, holdsBrand, TreeAsClause } from './brand.js';
import { bsonType, defineField, isPlainObject, kindOf, Plain } from './objects.js';

/**
 * How many levels a clause of each grammar may nest, each object and list one level, as mongod 8.0.17 takes it (its
 * probes): it refuses a command nesting past 201 levels, which leaves a find's filter or projection 200, an update
 * document 198 (a `$set` value 196), an array filter 197; an inserted document, or the row an upsert seeds, 180. An
 * expression counts each operator twice, as mongod writes its arguments back as a list, below the field it computes.
 */
export const MAX_DEPTH = { arrayFilter: 197, document: 180, expression: 200, filter: 200, projection: 200, update: 198 } as const;

export type DepthGrammar = keyof typeof MAX_DEPTH;

/** Each container's height, as {@link rawHeight} measures it. */
const rawHeights = new WeakMap<object, number>();

/** Where a list is read: in a clause, at `at`; or as a caller's option or argument, `name` of `caller`. See {@link assertList}. */
export type ListSite = { at: string } | { caller: string, name: string };

/** What a walk read of a container, once: a list's items, an object's or a `Map`'s entries. */
type Read = readonly (readonly [unknown, unknown])[] | readonly unknown[];

/**
 * How a copy reads a container's keys holding `undefined`: kept; left out, and below too; left out at an update's top, a
 * clause or a condition's clause, each saying how what it holds is read.
 */
type Reading = 'clause' | 'condition' | 'keep' | 'leave' | 'update';

/**
 * The keys holding `undefined` a copy leaves out, as the driver's `ignoreUndefined` writes them: an object's and a
 * `Map`'s, never a list's elements, which BSON writes as `null`. `value`: every one, at any depth. `update`: an update
 * of operators', a clause's and an entry's too, and every one below an entry but those of the clauses `conditions`
 * names, whose values are conditions: a key left out of one would widen what it matches.
 */
export type UndefinedKeys = { readonly conditions: ReadonlySet<string>, readonly from: 'update' } | { readonly from: 'value' };

/**
 * Refuses `raw`, sitting `outerDepth` levels down, where its objects and lists nest past `grammar`'s {@link MAX_DEPTH}, or where one holds itself. The walk
 * stops at the limit, so its stack stays shallow, and remembers how deep each finished node goes, so a node shared
 * many times over is walked once.
 */
export function assertDepth(raw: unknown, at = '', grammar: DepthGrammar = 'filter', outerDepth = grammar === 'expression' ? 1 : 0): void {
	walkDepth(raw, at, grammar, outerDepth);
}

/**
 * Refuses `list` where it is no list, or at its first hole, an index it doesn't own: BSON holds no sparse list, and a
 * list's `length` may promise far more elements than it holds. A list of a clause (`{ at }`, an update's array filters)
 * is refused as the clause is, with a `ClauseError` (`InvalidClause`, `SparseArray`); a list a caller hands as an option
 * or argument (`{ caller, name }`) with a `TypeError`, a programmer's mistake. A dense list costs one pass; the walks
 * over clauses check as they go, with {@link sparseList}.
 */
export function assertList(list: unknown, site: ListSite): asserts list is readonly unknown[] {
	const isClause = 'at' in site;

	if (!Array.isArray(list)) {
		throw isClause ? new ClauseError('InvalidClause', site.at, `${site.at} must be a list, got ${bsonType(list)}`) : new TypeError(`${site.caller}: expected ${site.name} to be a list, got ${kindOf(list)}`);
	}

	for (let index = 0; index < list.length; index++) {
		if (Object.hasOwn(list, index)) continue;

		throw isClause ? sparseList(site.at, index) : new TypeError(`${site.caller}: expected ${site.name} to be a list without holes, found one at ${index}`);
	}
}

/**
 * Refuses `value` stored at `path` of a row where the row would nest past a document's depth, as mongod refuses the
 * row an upsert inserts: the row and the objects of the path's segments, then the value's own levels.
 */
export function assertRowDepth(path: FieldPath, value: unknown): void {
	assertRowLevels(path, valueDepth(value));
}

/** {@link assertRowDepth} for a value of `levels` levels, measured by its caller. */
export function assertRowLevels(path: FieldPath, levels: number): void {
	if (path.segments.length + levels > MAX_DEPTH.document) throw new ClauseError('NestingDepth', path.raw, `Document exceeds maximum nesting depth of ${MAX_DEPTH.document}`);
}

/**
 * `raw` copied, refused as {@link assertDepth} refuses it, in the same walk: what a parse reads, so a tree's values
 * are its own and the caller may change its object after. Each property is read once, so the value checked is the
 * value kept. Objects keep their prototype (a null one too), a node shared stays shared, and a `Date` and a `RegExp` are
 * copied; bytes (a `Buffer`, a typed array, an `ArrayBuffer`, a `DataView`) and every other value of a class (a BSON
 * value, read as one whole) are kept by identity, for the caller to treat as immutable.
 */
export function copyChecked(raw: unknown, at = '', grammar: DepthGrammar = 'filter', outerDepth = grammar === 'expression' ? 1 : 0, undefinedKeys?: UndefinedKeys): unknown {
	const copies = new Copies(undefinedKeys);
	const height = walkDepth(raw, at, grammar, outerDepth, copies);
	const copy = copies.of(raw, copies.start);

	// The walk measured the copy as {@link rawHeight} does: a tree parsed from it knows its height without a walk.
	if (grammar !== 'document' && grammar !== 'expression' && isContainer(copy)) rawHeights.set(copy, height);

	return copy;
}

/** A leaf copied where it is a plain value a caller edits in place (a `Date`, a `RegExp`); bytes and BSON values kept by identity. */
function copyLeaf(value: unknown): unknown {
	if (value instanceof Date) return new Date(value.getTime());
	if (value instanceof RegExp) return new RegExp(value.source, value.flags);

	return value;
}

/**
 * `value` copied as a parse copies its input, without its checks: what the library hands out of a tree (what
 * `serialize` writes, the values a query finds), so no edit of it reaches the tree. A primitive is itself.
 */
export function copyOut<TValue>(value: TValue): TValue {
	const copies = new Map<object, unknown>();
	const copy = (item: unknown): unknown => {
		if (!isContainer(item)) return copyLeaf(item);

		const known = copies.get(item);

		if (known !== undefined) return known;

		if (Array.isArray(item)) {
			const list: unknown[] = [];

			copies.set(item, list);
			for (const each of item) list.push(copy(each));

			return list;
		}
		if (item instanceof Map) {
			const map = new Map();

			copies.set(item, map);
			for (const [key, each] of item) map.set(key, copy(each));

			return map;
		}

		const object = emptyLike(item);

		copies.set(item, object);
		for (const [key, each] of Object.entries(item)) setField(object, key, copy(each));

		return object;
	};

	return copy(value) as TValue;
}

/** An empty object of `value`'s prototype. */
export function emptyLike(value: object): Plain {
	const prototype = Object.getPrototypeOf(value) as null | object;

	return (prototype === Object.prototype ? {} : Object.create(prototype)) as Plain;
}

function isContainer(value: unknown): value is Map<unknown, unknown> | object {
	return Array.isArray(value) || value instanceof Map || isPlainObject(value);
}

function isEmpty(value: object): boolean {
	return value instanceof Map ? value.size === 0 : Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0;
}

/** `list` with each item mapped; the same list when none changes. */
export function mapList<T>(list: readonly T[], map: (item: T, index: number) => T): readonly T[] {
	let result: T[] | undefined;

	for (const [index, item] of list.entries()) {
		const mapped = map(item, index);

		if (!Object.is(mapped, item)) (result ??= list.slice())[index] = mapped;
	}

	return result ?? list;
}

/** `list`, refused as {@link assertList} refuses it, where given: `undefined` or a JavaScript caller's `null` is none. */
export function optionalList<TItem>(list: null | readonly TItem[] | undefined, site: ListSite): readonly TItem[] | undefined {
	const given = list ?? undefined;

	if (given !== undefined) assertList(given, site);

	return given;
}

/**
 * How many objects and lists deep `raw` nests, each one level, an empty one too: as {@link assertDepth} counts a clause
 * of any grammar but an expression's or a document's. A container is measured once: what a tree holds is its own and
 * never changes, so the height is kept beside it.
 */
export function rawHeight(raw: unknown): number {
	if (!isContainer(raw)) return 0;

	const known = rawHeights.get(raw);

	if (known !== undefined) return known;

	let height = 1;

	for (const item of Array.isArray(raw) ? raw : raw instanceof Map ? raw.values() : Object.values(raw)) height = Math.max(height, 1 + rawHeight(item));
	rawHeights.set(raw, height);

	return height;
}

function setField(target: Plain, key: string, value: unknown): void {
	if (key === '__proto__') defineField(target, key, value);
	else target[key] = value;
}

/** The refusal of a list at `at` with a hole at `index`. */
export function sparseList(at: string, index: number): ClauseError {
	return new ClauseError('SparseArray', at, `The list at '${at}' has a hole at ${index}: BSON holds no sparse list`);
}

/** `take`'s value for `site`, refused by `check` where it differs from the value given: one the site can't hold. */
export function takeValue(take: ValueTake, site: Parameters<ValueTake>[0], check?: (value: unknown) => void): unknown {
	const value = take(site);

	if (check && !Object.is(value, site.value)) check(value);

	return value;
}

/**
 * How many objects and lists deep `value` nests, as a stored document's limit counts them: 0 for a value that is
 * neither, and for an empty object or list, which holds no value a level down. A node met again is measured once.
 */
export function valueDepth(value: unknown, known = new Map<object, number>()): number {
	if ((!Array.isArray(value) && !isPlainObject(value)) || isEmpty(value)) return 0;

	const measured = known.get(value);

	if (measured !== undefined) return measured;

	let depth = 0;

	for (const item of Array.isArray(value) ? value : Object.values(value)) depth = Math.max(depth, valueDepth(item, known));
	known.set(value, depth + 1);

	return depth + 1;
}

/** {@link assertDepth}'s walk, giving `raw`'s height as it counts it; with `copies`, copying it as it goes. */
function walkDepth(raw: unknown, at: string, grammar: DepthGrammar, outerDepth: number, copies?: Copies): number {
	const limit = MAX_DEPTH[grammar];
	const isExpression = grammar === 'expression';
	const open = new Set<object>();
	const heights = new Map<object, number>();
	const tells = copies?.tells ?? false;
	const refuse = () => new ClauseError('NestingDepth', at, `The clause nests more than ${limit} levels deep`);
	const visit = (value: unknown, depth: number, reading: Reading): number => {
		if (!isContainer(value)) return 0;
		if (holdsBrand(value)) throw new TreeAsClause(`expected a plain clause, got ${value === raw ? '' : 'one holding '}${described(value)}`);
		// A stored document's limit counts the levels its values sit at: an empty object or list holds none.
		if (grammar === 'document' && isEmpty(value)) {
			copies?.putEmpty(value);
			return 0;
		}

		const known = heights.get(value);

		if (known !== undefined) {
			if (depth + known - 1 > limit) throw refuse();
			// Read before, perhaps another way: its copy this way is made from what was read of it, not read again.
			if (copies && !copies.has(value, reading)) copies.of(value, reading);
			return known;
		}
		if (depth > limit) throw refuse();
		if (open.has(value)) throw new ClauseError('NotPlainData', at, 'The clause holds itself');

		open.add(value);

		let height = 1;
		let isHolding = false;

		if (Array.isArray(value)) {
			// Each item read once: the copy holds what was checked.
			const items: unknown[] = [];
			const below = tells ? copies!.below(reading, undefined) : reading;

			for (let index = 0; index < value.length; index++) {
				if (!Object.hasOwn(value, index)) throw sparseList(at, index);

				const item: unknown = value[index];

				items.push(item);
				height = Math.max(height, 1 + visit(item, depth + 1, below));
				if (tells && !isHolding) isHolding = copies!.holds(item);
			}
			copies?.put(value, items, reading, isHolding);
		} else {
			const entries: [unknown, unknown][] = value instanceof Map ? [...value.entries()] : Object.entries(value);

			for (const [key, item] of entries) {
				const below = tells && reading !== 'keep' && reading !== 'leave' ? copies!.below(reading, key) : reading;

				// An operator's argument is a list to mongod, written as one or not: a level of its own.
				if (isExpression && typeof key === 'string' && key.startsWith('$') && !Array.isArray(item)) {
					if (depth + 1 > limit) throw refuse();
					height = Math.max(height, 2 + visit(item, depth + 2, below));
				} else {
					height = Math.max(height, 1 + visit(item, depth + 1, below));
				}
				if (tells && !isHolding) isHolding = item === undefined || copies!.holds(item);
			}

			copies?.put(value, entries, reading, isHolding);
		}
		open.delete(value);
		heights.set(value, height);

		return height;
	};

	// An expression computes a field: it starts a level down, or as many as sit above it.
	return visit(raw, 1 + outerDepth, copies?.start ?? 'keep');
}

/**
 * The copies a walk makes. A container holding no key with `undefined`, at any depth, reads alike every way: it is
 * copied once, and its copy shared wherever it sits. One holding such a key is copied once for each way it is read,
 * from what the walk read of it, so a node shared stays shared within a reading, and is never read twice.
 */
class Copies {
	/** The containers holding a key with `undefined`, below them too: read with `undefinedKeys` only. */
	private holding?: Set<object>;
	private perReading?: Map<Reading, Map<object, unknown>>;
	private read?: Map<object, Read>;
	/** Copies of containers that read alike every way. */
	private readonly shared = new Map<object, unknown>();
	readonly start: Reading;

	constructor(private readonly undefinedKeys: undefined | UndefinedKeys) {
		this.start = !undefinedKeys ? 'keep' : undefinedKeys.from === 'value' ? 'leave' : 'update';
	}

	/** How what `key` holds is read, in a container read by `reading`; a list's elements by `undefined`. */
	below(reading: Reading, key: unknown): Reading {
		switch (reading) {
			case 'clause': return 'leave';
			case 'condition': return 'keep';
			case 'update': return key === undefined || this.undefinedKeys?.from !== 'update' ? 'keep' : this.undefinedKeys.conditions.has(String(key)) ? 'condition' : 'clause';
			default: return reading;
		}
	}

	private copyOf(value: object, read: Read, reading: Reading): unknown {
		if (Array.isArray(value)) {
			const below = this.below(reading, undefined);

			return (read as readonly unknown[]).map(item => this.of(item, below));
		}

		const entries = read as readonly (readonly [unknown, unknown])[];
		const kept = reading === 'keep' || !this.holding!.has(value) ? entries : entries.filter(([, item]) => item !== undefined);

		if (value instanceof Map) return new Map(kept.map(([key, item]) => [key, this.of(item, this.below(reading, key))]));

		const copy = emptyLike(value);

		for (const [key, item] of kept) setField(copy, key as string, this.of(item, this.below(reading, key)));

		return copy;
	}

	/** Whether `value` has its copy as `reading` reads it. */
	has(value: object, reading: Reading): boolean {
		return this.shared.has(value) || !!this.perReading?.get(reading)?.has(value);
	}

	/** Whether the walk found a key holding `undefined` in `value`, at any depth. */
	holds(value: unknown): boolean {
		return this.holding !== undefined && isContainer(value) && this.holding.has(value);
	}

	/** `value`'s copy as `reading` reads it: a container's, made from what the walk read of it where it is first read so. */
	of(value: unknown, reading: Reading): unknown {
		if (!isContainer(value)) return copyLeaf(value);

		const shared = this.shared.get(value);

		if (shared !== undefined) return shared;

		this.perReading ??= new Map();

		let copies = this.perReading.get(reading);

		if (!copies) this.perReading.set(reading, copies = new Map());
		if (!copies.has(value)) copies.set(value, this.copyOf(value, this.read!.get(value)!, reading));

		return copies.get(value);
	}

	/**
	 * `value`, whose contents the walk read as `read`, copied as `reading` reads it, once its contents are copied: once
	 * for every reading, where it holds no key with `undefined`; otherwise for `reading`, kept for another.
	 */
	put(value: object, read: Read, reading: Reading, isHolding: boolean): void {
		if (!isHolding) {
			this.shared.set(value, this.copyOf(value, read, 'keep'));
			return;
		}

		// Kept only once a container holds a key with `undefined`: a walk without one keeps none of it.
		(this.holding ??= new Set()).add(value);
		(this.read ??= new Map()).set(value, read);
		this.of(value, reading);
	}

	/** An empty `value`'s copy, alike every way. */
	putEmpty(value: object): void {
		if (!this.shared.has(value)) this.shared.set(value, Array.isArray(value) ? [] : value instanceof Map ? new Map() : emptyLike(value));
	}

	/** Whether a key holding `undefined` is told from the rest: only with `undefinedKeys`. */
	get tells(): boolean {
		return this.undefinedKeys !== undefined;
	}
}
