import { z } from 'zod';

import type { SegmentReading, SegmentResolver } from '../clauses/path.js';

import { Digits, NumericSegment } from '../clauses/shared/segments.js';

type Def = z.core.$ZodTypeDef & Record<string, any>;

/** Whether a path is read by what a pipe takes (`in`, as a clause's own path is) or by what it makes, as the row holds it. */
type PipeSide = 'in' | 'out';

type SegmentKind = 'field' | 'index' | 'key';

const CACHE_LIMIT = 1000;
const CACHE_KEY_LENGTH = 256;
/** How deep a walk follows a schema of itself (through `z.lazy`) before it stops reading the path by the schema. */
const MAX_SCHEMA_DEPTH = 32;
/** How many schemas below a lazy reading one segment may visit; past it the segment reads as without a schema. */
const MAX_VISITS = 512;
/** How many schemas a value may be held by on the `out` side; past it the model reads as one that doesn't say. */
const MAX_HELD = 64;

/** {@link children}' results, per schema and key: a model's schemas don't change, and clauses name the same paths again and again. */
const childrenCache = sideCaches();

/** {@link fieldsAt}' results, per model and path, as {@link remember} keeps them. */
const fieldsCache = sideCaches();

/** {@link segmentKinds}' results, per schema and key. */
const kindsCache = new WeakMap<z.ZodType, Map<string, SegmentKind[]>>();

/** How many keys with a numeric segment each cache above holds, under a limit of their own. */
const numericCounts = new WeakMap<Map<string, unknown>, number>();

/** Each lazy's schema, resolved once: a getter that builds a new schema on each call would defeat the walks' `seen`. */
const lazyCache = new WeakMap<z.ZodType, z.ZodType>();

/** What a key below a schema that doesn't say what it holds may be, on the `out` side. */
const undeclared: z.ZodType = z.unknown();

/** The schema types that don't say what they hold. */
const unsayingTypes: ReadonlySet<string> = new Set(['any', 'custom', 'transform', 'unknown']);

/** The schema types {@link unwrap} sees through to their inner type. */
const wrapperTypes: ReadonlySet<string> = new Set(['catch', 'default', 'nonoptional', 'nullable', 'optional', 'prefault', 'readonly']);

/** One schema of a walk, with the schemas of itself above it (only those below a lazy, where it may meet them again). */
interface WalkFrame {
	above?: WalkStep,
	depth: number,
	isRecursive: boolean,
	schema: z.ZodType
}

interface WalkStep {
	schema: z.ZodType,
	up?: WalkStep
}

/** Every schema `key` may name below `schema`, unwrapped: one per union or intersection option that declares it. */
export function children(schema: z.ZodType, key: string, side: PipeSide = 'in'): z.ZodType[] {
	let byKey = childrenCache[side].get(schema);
	if (!byKey) childrenCache[side].set(schema, byKey = new Map());

	let found = byKey.get(key);
	if (!found) {
		const all = (declared(schema, key, side) ?? (side === 'out' ? [undeclared] : [])).map(unwrap);
		found = all.length > 1 ? [...new Set(all)] : all;
		remember(byKey, key, found);
	}
	return found;
}

/** Whether `schema`, wrappers and all, reads through a `z.lazy`: what a schema of itself goes through. */
function crossesLazy(schema: z.ZodType): boolean {
	let current = schema;

	for (;;) {
		const def = current.def as Def;

		if (def.type === 'lazy') return true;
		if (!wrapperTypes.has(def.type)) return false;
		current = def.innerType as z.ZodType;
	}
}

/**
 * The schemas `schema` declares for `key`, still wrapped; see `children`. A schema met again on the way down (an array
 * or union of itself through `z.lazy`, as `z.json()` is) declares nothing more, so the path reads as without a schema;
 * `undefined` where the walk below a lazy ran past its bound. On the `out` side a schema that doesn't say what it holds
 * declares {@link undeclared}.
 */
export function declared(schema: z.ZodType, key: string, side: PipeSide = 'in'): undefined | z.ZodType[] {
	const isIndex = Digits.test(key);

	return walkSchemas<z.ZodType>(schema, (def) => {
		switch (def.type) {
			case 'array': return isIndex ? { found: [def.element as z.ZodType] } : { next: [def.element as z.ZodType] };
			case 'intersection': return { next: [def.left as z.ZodType, def.right as z.ZodType] };
			case 'object': {
				const shape = def.shape as Record<string, z.ZodType>;
				const catchall = def.catchall as undefined | z.ZodType;

				if (Object.hasOwn(shape, key)) return { found: [shape[key]!] };
				return { found: catchall && catchall.def.type !== 'never' ? [catchall] : [] };
			}
			case 'pipe': return side === 'in' && 'reverseTransform' in def ? {} : { next: [def[side] as z.ZodType] };
			case 'record': return { found: [def.valueType as z.ZodType] };
			case 'tuple': {
				if (side === 'out' && !isIndex) return { next: itemsOf(def) };

				const item = isIndex ? (def.items as z.ZodType[])[Number(key)] ?? (def.rest as null | z.ZodType) : null;

				return { found: item ? [item] : [] };
			}
			case 'union': return { next: def.options as z.ZodType[] };
			default: return side === 'out' && unsayingTypes.has(def.type) ? { found: [undeclared] } : {};
		}
	});
}

/** The schemas a dotted path may reach, unwrapped; more than one through a union or intersection. */
export function fieldsAt(model: z.ZodType, path: string, side: PipeSide = 'in'): z.ZodType[] {
	let byPath = fieldsCache[side].get(model);
	if (!byPath) fieldsCache[side].set(model, byPath = new Map());

	let schemas = byPath.get(path);
	if (!schemas) {
		schemas = [model];
		for (const key of path === '' ? [] : path.split('.')) {
			schemas = side === 'out' ? heldAt(schemas, key) : schemas.length === 1 ? children(schemas[0]!, key) : [...new Set(schemas.flatMap(schema => children(schema, key)))];
		}
		remember(byPath, path, schemas);
	}
	return schemas;
}

/** The schemas `key` may name below any of `schemas`, as the row holds them. */
export function heldAt(schemas: z.ZodType[], key: string): z.ZodType[] {
	return schemas.length === 1 ? withinHeld(children(schemas[0]!, key, 'out')) : withinHeld(new Set(schemas.flatMap(schema => children(schema, key, 'out'))));
}

/** The schemas an item of a list may be held by, at any place of it, where the list is held by any of `schemas`. */
export function heldInLists(schemas: z.ZodType[]): z.ZodType[] {
	return withinHeld(new Set(schemas.flatMap(schema => walkSchemas<z.ZodType>(schema, (def) => {
		switch (def.type) {
			case 'array': return { found: [def.element as z.ZodType] };
			case 'intersection': return { next: [def.left as z.ZodType, def.right as z.ZodType] };
			case 'pipe': return { next: [def.out as z.ZodType] };
			case 'tuple': return { found: itemsOf(def) };
			case 'union': return { next: def.options as z.ZodType[] };
			default: return unsayingTypes.has(def.type) ? { found: [undeclared] } : {};
		}
	}) ?? [undeclared]).map(unwrap)));
}

/** The schemas of a tuple's items, the rest's last. */
function itemsOf(def: Def): z.ZodType[] {
	return def.rest ? [...def.items, def.rest] : def.items;
}

/** What `text` is below `schema`, per option; `undefined` where the walk below a lazy ran past its bound. */
function kindsOf(schema: z.ZodType, text: string): SegmentKind[] | undefined {
	const isIndex = Digits.test(text);

	return walkSchemas<SegmentKind>(schema, (def) => {
		switch (def.type) {
			case 'array': return isIndex ? { found: ['index'] } : { next: [def.element as z.ZodType] };
			case 'intersection': return { next: [def.left as z.ZodType, def.right as z.ZodType] };
			case 'object': {
				const catchall = def.catchall as undefined | z.ZodType;

				if (Object.hasOwn(def.shape as object, text)) return { found: ['field'] };
				return { found: catchall && catchall.def.type !== 'never' ? ['key'] : [] };
			}
			case 'pipe': return 'reverseTransform' in def ? {} : { next: [def.in as z.ZodType] };
			case 'record': return { found: ['key'] };
			case 'tuple': return { found: isIndex && ((def.items as z.ZodType[])[Number(text)] ?? def.rest) ? ['index'] : [] };
			case 'union': return { next: def.options as z.ZodType[] };
			default: return {};
		}
	});
}

/**
 * The schemas a value that is no list may be held by at `schema`, as the row holds it: a union's options, a list's or
 * tuple's items (a clause's value is compared with each) and what a pipe makes; `undefined` as {@link declared}.
 */
export function leavesOf(schema: z.ZodType): undefined | z.ZodType[] {
	return walkSchemas<z.ZodType>(schema, (def, leaf) => {
		switch (def.type) {
			case 'array': return { next: [def.element as z.ZodType] };
			case 'intersection': return { next: [def.left as z.ZodType, def.right as z.ZodType] };
			case 'pipe': return 'reverseTransform' in def ? { found: [leaf] } : { next: [def.out as z.ZodType] };
			case 'tuple': return { next: itemsOf(def) };
			case 'union': return { next: def.options as z.ZodType[] };
			default: return { found: [leaf] };
		}
	});
}

/**
 * Stores what a key or path of a clause resolved to in one of the caches above: it resolves, is at most
 * {@link CACHE_KEY_LENGTH} long, and the cache holds fewer than {@link CACHE_LIMIT}. Keys come from the clause, which
 * may be untrusted; anything else is resolved afresh each time. A key with a numeric segment (a position, which a
 * clause may name without end, or a numeric key) is kept under a limit of its own, so such keys can't crowd out the
 * model's own; a tuple's or an object's schema depends on the number, so each is kept as it is spelt.
 */
function remember<T>(cache: Map<string, T[]>, key: string, found: T[]): void {
	if (found.length === 0 || key.length > CACHE_KEY_LENGTH) return;

	if (!NumericSegment.test(key)) {
		if (cache.size - (numericCounts.get(cache) ?? 0) < CACHE_LIMIT) cache.set(key, found);
		return;
	}

	const count = numericCounts.get(cache) ?? 0;

	if (count < CACHE_LIMIT) {
		cache.set(key, found);
		numericCounts.set(cache, count + 1);
	}
}

/**
 * Reads each segment of a path by `model`: an array or tuple position is an index, a record's or catchall's key a key,
 * an object's own key a field. Where union options disagree on digits, both readings are kept (`digits`); a segment the
 * model doesn't declare, or one past a schema of itself, reads as it would without a schema.
 */
export function schemaResolver(model: z.ZodType): SegmentResolver {
	return (prefix, text): SegmentReading => {
		const kinds = [...new Set(fieldsAt(model, prefix.join('.')).flatMap(schema => segmentKinds(schema, text)))];
		const isDigits = Digits.test(text);

		if (kinds.length === 0) return { isDeclared: false, kind: isDigits ? 'digits' : 'field' };
		if (kinds.length === 1) return { isDeclared: true, kind: kinds[0]! };

		return { isDeclared: true, kind: isDigits ? 'digits' : kinds.includes('key') ? 'key' : 'field' };
	};
}

/** What `text` is below `schema`: one reading per union or intersection option that declares it. */
function segmentKinds(schema: z.ZodType, text: string): SegmentKind[] {
	let byKey = kindsCache.get(schema);
	if (!byKey) kindsCache.set(schema, byKey = new Map());

	let found = byKey.get(text);
	if (!found) {
		found = [...new Set(kindsOf(schema, text) ?? [])];
		remember(byKey, text, found);
	}
	return found;
}

function sideCaches(): Record<PipeSide, WeakMap<z.ZodType, Map<string, z.ZodType[]>>> {
	return { in: new WeakMap(), out: new WeakMap() };
}

/** `schema` without its wrappers and lazies, however many; a lazy met again in one chain ends it there. */
export function unwrap(schema: z.ZodType): z.ZodType {
	let current = schema;
	const lazies = new Set<z.ZodType>();

	for (;;) {
		const def = current.def as Def;

		if (wrapperTypes.has(def.type)) {
			current = def.innerType as z.ZodType;
		} else if (def.type === 'lazy' && !lazies.has(current)) {
			lazies.add(current);

			let resolved = lazyCache.get(current);
			if (!resolved) lazyCache.set(current, resolved = (def.getter as () => z.ZodType)());
			current = resolved;
		} else {
			return current;
		}
	}
}

/**
 * Walks `schema` depth first, with a stack of its own, so a finite schema of any depth (an intersection or array
 * chained thousands deep) is read whole without the call stack. `step` says what each unwrapped schema declares
 * (`found`) and where to go on (`next`), in order. Below a lazy, where a schema may be met again, a schema already on
 * the way down is passed over, and the walk stops past {@link MAX_SCHEMA_DEPTH} levels or {@link MAX_VISITS} schemas,
 * coming back `undefined` for the second.
 */
function walkSchemas<T>(schema: z.ZodType, step: (def: Def, schema: z.ZodType) => { found?: readonly T[], next?: readonly z.ZodType[] }): T[] | undefined {
	const found: T[] = [];
	const stack: WalkFrame[] = [{ depth: 0, isRecursive: false, schema }];
	let left = MAX_VISITS;

	while (stack.length > 0) {
		const frame = stack.pop()!;
		const unwrapped = unwrap(frame.schema);
		const isRecursive = frame.isRecursive || crossesLazy(frame.schema);

		if (isRecursive) {
			let isMet = false;

			for (let at = frame.above; at && !isMet; at = at.up) isMet = at.schema === unwrapped;
			if (isMet || frame.depth > MAX_SCHEMA_DEPTH) continue;
			if (--left < 0) return undefined;
		}

		const above = isRecursive ? { schema: unwrapped, up: frame.above } : frame.above;

		const result = step(unwrapped.def as Def, unwrapped);

		if (result.found) found.push(...result.found);

		const next = result.next ?? [];

		for (let index = next.length - 1; index >= 0; index--) {
			stack.push({ above, depth: isRecursive ? frame.depth + 1 : frame.depth, isRecursive, schema: next[index]! });
		}
	}

	return found;
}

/** `found`, unless a model that builds a schema of itself anew each time makes them more than a value's schemas can be. */
function withinHeld(found: Iterable<z.ZodType>): z.ZodType[] {
	const held = [...found];

	return held.length > MAX_HELD ? [undeclared] : held;
}
