import type { z } from 'zod';

import type { SegmentReading, SegmentResolver } from '../clauses/path.js';

type Def = z.core.$ZodTypeDef & Record<string, any>;

const CACHE_LIMIT = 1000;
const CACHE_KEY_LENGTH = 256;
const numericSegment = /(?:^|\.)\d+(?:\.|$)/;
const digits = /^\d+$/;

/** {@link children}' results, per schema and key: a model's schemas don't change, and clauses name the same paths again and again. */
const childrenCache = new WeakMap<z.ZodType, Map<string, z.ZodType[]>>();

/** {@link fieldsAt}' results, per model and path, as {@link remember} keeps them. */
const fieldsCache = new WeakMap<z.ZodType, Map<string, z.ZodType[]>>();

/** {@link segmentKinds}' results, per schema and key. */
const kindsCache = new WeakMap<z.ZodType, Map<string, SegmentKind[]>>();

/** The schema types {@link unwrap} sees through to their inner type. */
const wrapperTypes: ReadonlySet<string> = new Set(['catch', 'default', 'nonoptional', 'nullable', 'optional', 'prefault', 'readonly']);

type SegmentKind = 'field' | 'index' | 'key';

/** Every schema `key` may name below `schema`, unwrapped: one per union or intersection option that declares it. */
export function children(schema: z.ZodType, key: string): z.ZodType[] {
	let byKey = childrenCache.get(schema);
	if (!byKey) childrenCache.set(schema, byKey = new Map());

	let found = byKey.get(key);
	if (!found) {
		const all = declared(schema, key).map(unwrap);
		found = all.length > 1 ? [...new Set(all)] : all;
		remember(byKey, key, found);
	}
	return found;
}

/** The schemas `schema` declares for `key`, still wrapped; see `children`. */
export function declared(schema: z.ZodType, key: string): z.ZodType[] {
	const def = unwrap(schema).def as Def;
	const isIndex = digits.test(key);

	switch (def.type) {
		case 'array': return isIndex ? [def.element as z.ZodType] : declared(def.element as z.ZodType, key);
		case 'intersection': return [...declared(def.left as z.ZodType, key), ...declared(def.right as z.ZodType, key)];
		case 'object': {
			const shape = def.shape as Record<string, z.ZodType>;
			const catchall = def.catchall as undefined | z.ZodType;
			if (Object.hasOwn(shape, key)) return [shape[key]!];
			return catchall && catchall.def.type !== 'never' ? [catchall] : [];
		}
		case 'pipe': return 'reverseTransform' in def ? [] : declared(def.in as z.ZodType, key);
		case 'record': return [def.valueType as z.ZodType];
		case 'tuple': {
			const item = isIndex ? (def.items as z.ZodType[])[Number(key)] ?? (def.rest as null | z.ZodType) : null;
			return item ? [item] : [];
		}
		case 'union': return (def.options as z.ZodType[]).flatMap(option => declared(option, key));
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

function kindsOf(schema: z.ZodType, text: string, depth: number): SegmentKind[] {
	// An array of itself (through z.lazy) has no end.
	if (depth > 32) return [];

	const def = unwrap(schema).def as Def;
	const isIndex = digits.test(text);

	switch (def.type) {
		case 'array': return isIndex ? ['index'] : kindsOf(def.element as z.ZodType, text, depth + 1);
		case 'intersection': return [...kindsOf(def.left as z.ZodType, text, depth + 1), ...kindsOf(def.right as z.ZodType, text, depth + 1)];
		case 'object': {
			const catchall = def.catchall as undefined | z.ZodType;

			if (Object.hasOwn(def.shape as object, text)) return ['field'];
			return catchall && catchall.def.type !== 'never' ? ['key'] : [];
		}
		case 'pipe': return 'reverseTransform' in def ? [] : kindsOf(def.in as z.ZodType, text, depth + 1);
		case 'record': return ['key'];
		case 'tuple': return isIndex && ((def.items as z.ZodType[])[Number(text)] ?? def.rest) ? ['index'] : [];
		case 'union': return (def.options as z.ZodType[]).flatMap(option => kindsOf(option, text, depth + 1));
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
	if (found.length > 0 && cache.size < CACHE_LIMIT && key.length <= CACHE_KEY_LENGTH && !numericSegment.test(key)) cache.set(key, found);
}

/**
 * Reads each segment of a path by `model`: an array or tuple position is an index, a record's or catchall's key a key,
 * an object's own key a field. Where union options disagree on digits, both readings are kept (`digits`); a segment the
 * model doesn't declare reads as it would without one.
 */
export function schemaResolver(model: z.ZodType): SegmentResolver {
	return (prefix, text): SegmentReading => {
		const kinds = [...new Set(fieldsAt(model, prefix.join('.')).flatMap(schema => segmentKinds(schema, text)))];
		const isDigits = digits.test(text);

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
		found = [...new Set(kindsOf(schema, text, 0))];
		remember(byKey, text, found);
	}
	return found;
}

export function unwrap(schema: z.ZodType): z.ZodType {
	let current = schema;

	for (;;) {
		const def = current.def as Def;

		if (wrapperTypes.has(def.type)) {
			current = def.innerType as z.ZodType;
		} else if (def.type === 'lazy') {
			current = (def.getter as () => z.ZodType)();
		} else {
			return current;
		}
	}
}
