import type { z } from 'zod';

import type { SegmentReading, SegmentResolver } from '../clauses/path.js';

import { Digits, NumericSegment } from '../clauses/shared/segments.js';

type Def = z.core.$ZodTypeDef & Record<string, any>;

type SegmentKind = 'field' | 'index' | 'key';

const CACHE_LIMIT = 1000;
const CACHE_KEY_LENGTH = 256;
/** How deep a walk follows a schema of itself (through `z.lazy`) before it stops reading the path by the schema. */
const MAX_SCHEMA_DEPTH = 32;
/** How many schemas below a lazy reading one segment may visit; past it the segment reads as without a schema. */
const MAX_VISITS = 512;

/** What one segment's walk may still visit. */
interface Budget {
	exhausted: boolean,
	left: number
}

/** {@link children}' results, per schema and key: a model's schemas don't change, and clauses name the same paths again and again. */
const childrenCache = new WeakMap<z.ZodType, Map<string, z.ZodType[]>>();

/** {@link fieldsAt}' results, per model and path, as {@link remember} keeps them. */
const fieldsCache = new WeakMap<z.ZodType, Map<string, z.ZodType[]>>();

/** {@link segmentKinds}' results, per schema and key. */
const kindsCache = new WeakMap<z.ZodType, Map<string, SegmentKind[]>>();

/** Each lazy's schema, resolved once: a getter that builds a new schema on each call would defeat the walks' `seen`. */
const lazyCache = new WeakMap<z.ZodType, z.ZodType>();

/** The schema types {@link unwrap} sees through to their inner type. */
const wrapperTypes: ReadonlySet<string> = new Set(['catch', 'default', 'nonoptional', 'nullable', 'optional', 'prefault', 'readonly']);

/** Every schema `key` may name below `schema`, unwrapped: one per union or intersection option that declares it. */
export function children(schema: z.ZodType, key: string): z.ZodType[] {
	let byKey = childrenCache.get(schema);
	if (!byKey) childrenCache.set(schema, byKey = new Map());

	let found = byKey.get(key);
	if (!found) {
		const budget: Budget = { exhausted: false, left: MAX_VISITS };
		const all = declared(schema, key, new Set(), budget).map(unwrap);
		found = budget.exhausted ? [] : all.length > 1 ? [...new Set(all)] : all;
		remember(byKey, key, found);
	}
	return found;
}

/** Whether `schema`, wrappers and all, reads through a `z.lazy`: what a schema of itself goes through. */
function crossesLazy(schema: z.ZodType): boolean {
	let current = schema;

	for (let step = 0; step < 64; step++) {
		const def = current.def as Def;

		if (def.type === 'lazy') return true;
		if (!wrapperTypes.has(def.type)) return false;
		current = def.innerType as z.ZodType;
	}

	return true;
}

/**
 * The schemas `schema` declares for `key`, still wrapped; see `children`. A schema met again on the way down (an array
 * or union of itself through `z.lazy`, as `z.json()` is) declares nothing more, so the path reads as without a schema.
 */
export function declared(schema: z.ZodType, key: string, seen: ReadonlySet<z.ZodType> = new Set(), budget: Budget = { exhausted: false, left: MAX_VISITS }, isRecursive = false): z.ZodType[] {
	const unwrapped = unwrap(schema);
	const recursive = isRecursive || crossesLazy(schema);

	if (!visit(unwrapped, seen, budget, recursive)) return [];

	const below = new Set(seen).add(unwrapped);
	const def = unwrapped.def as Def;
	const isIndex = Digits.test(key);

	switch (def.type) {
		case 'array': return isIndex ? [def.element as z.ZodType] : declared(def.element as z.ZodType, key, below, budget, recursive);
		case 'intersection': return [...declared(def.left as z.ZodType, key, below, budget, recursive), ...declared(def.right as z.ZodType, key, below, budget, recursive)];
		case 'object': {
			const shape = def.shape as Record<string, z.ZodType>;
			const catchall = def.catchall as undefined | z.ZodType;
			if (Object.hasOwn(shape, key)) return [shape[key]!];
			return catchall && catchall.def.type !== 'never' ? [catchall] : [];
		}
		case 'pipe': return 'reverseTransform' in def ? [] : declared(def.in as z.ZodType, key, below, budget, recursive);
		case 'record': return [def.valueType as z.ZodType];
		case 'tuple': {
			const item = isIndex ? (def.items as z.ZodType[])[Number(key)] ?? (def.rest as null | z.ZodType) : null;
			return item ? [item] : [];
		}
		case 'union': return (def.options as z.ZodType[]).flatMap(option => declared(option, key, below, budget, recursive));
		default: return [];
	}
}

/** The schemas a dotted path may reach, unwrapped; more than one through a union or intersection. */
export function fieldsAt(model: z.ZodType, path: string): z.ZodType[] {
	let byPath = fieldsCache.get(model);
	if (!byPath) fieldsCache.set(model, byPath = new Map());

	let schemas = byPath.get(path);
	if (!schemas) {
		schemas = [model];
		for (const key of path === '' ? [] : path.split('.')) {
			schemas = schemas.length === 1 ? children(schemas[0]!, key) : [...new Set(schemas.flatMap(schema => children(schema, key)))];
		}
		remember(byPath, path, schemas);
	}
	return schemas;
}

function kindsOf(schema: z.ZodType, text: string, seen: ReadonlySet<z.ZodType>, budget: Budget, isRecursive = false): SegmentKind[] {
	const unwrapped = unwrap(schema);
	const recursive = isRecursive || crossesLazy(schema);

	if (!visit(unwrapped, seen, budget, recursive)) return [];

	const below = new Set(seen).add(unwrapped);
	const def = unwrapped.def as Def;
	const isIndex = Digits.test(text);

	switch (def.type) {
		case 'array': return isIndex ? ['index'] : kindsOf(def.element as z.ZodType, text, below, budget, recursive);
		case 'intersection': return [...kindsOf(def.left as z.ZodType, text, below, budget, recursive), ...kindsOf(def.right as z.ZodType, text, below, budget, recursive)];
		case 'object': {
			const catchall = def.catchall as undefined | z.ZodType;

			if (Object.hasOwn(def.shape as object, text)) return ['field'];
			return catchall && catchall.def.type !== 'never' ? ['key'] : [];
		}
		case 'pipe': return 'reverseTransform' in def ? [] : kindsOf(def.in as z.ZodType, text, below, budget, recursive);
		case 'record': return ['key'];
		case 'tuple': return isIndex && ((def.items as z.ZodType[])[Number(text)] ?? def.rest) ? ['index'] : [];
		case 'union': return (def.options as z.ZodType[]).flatMap(option => kindsOf(option, text, below, budget, recursive));
		default: return [];
	}
}

/**
 * Stores what a key or path of a clause resolved to in one of the caches above, if it is the model's own: it
 * resolves, holds no numeric segment and is at most {@link CACHE_KEY_LENGTH} long, and the cache holds fewer than
 * {@link CACHE_LIMIT}. Keys come from the clause, which may be untrusted; anything else is resolved afresh each time.
 *
 * A numeric segment is an array or tuple position (`tags.0`, `tags.1`, ...), which a clause may name without end, or
 * a numeric object key; a tuple's or an object's schema depends on the number, so it is neither cached nor rewritten
 * to share an entry.
 */
function remember<T>(cache: Map<string, T[]>, key: string, found: T[]): void {
	if (found.length > 0 && cache.size < CACHE_LIMIT && key.length <= CACHE_KEY_LENGTH && !NumericSegment.test(key)) cache.set(key, found);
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
		const budget: Budget = { exhausted: false, left: MAX_VISITS };
		const kinds = kindsOf(schema, text, new Set(), budget);
		found = budget.exhausted ? [] : [...new Set(kinds)];
		remember(byKey, text, found);
	}
	return found;
}

/** `schema` without its wrappers and lazies; a lazy that only ever yields another stops after a bounded number of steps. */
export function unwrap(schema: z.ZodType): z.ZodType {
	let current = schema;

	for (let step = 0; step < 64; step++) {
		const def = current.def as Def;

		if (wrapperTypes.has(def.type)) {
			current = def.innerType as z.ZodType;
		} else if (def.type === 'lazy') {
			let resolved = lazyCache.get(current);
			if (!resolved) lazyCache.set(current, resolved = (def.getter as () => z.ZodType)());
			current = resolved;
		} else {
			return current;
		}
	}

	return current;
}

/**
 * Whether a walk goes on into `schema`: not met on the way down, and, below a lazy (`recursive`), within the depth and
 * the segment's budget. A schema with no lazy is finite, so it is walked whole.
 */
function visit(schema: z.ZodType, seen: ReadonlySet<z.ZodType>, budget: Budget, recursive: boolean): boolean {
	if (seen.has(schema)) return false;
	if (!recursive) return true;
	if (seen.size > MAX_SCHEMA_DEPTH || budget.exhausted) return false;
	if (--budget.left < 0) budget.exhausted = true;

	return !budget.exhausted;
}
