import { z } from 'zod';

import type { ClauseErrorCode } from '../clauses/errors.js';
import type { FilterTree } from '../clauses/filter/nodes.js';
import type { PathMatcher } from '../clauses/matcher.js';
import type { FieldPath } from '../clauses/path.js';
import type { DotNotation } from '../dot-notation.js';
import type { ObjFilter } from '../filter.js';

import { RootContext } from '../clauses/context.js';
import { isClauseError } from '../clauses/errors.js';
import { walkClauses } from '../clauses/filter/queries.js';
import { comparisons, fieldConditions, mapValues, serialize } from '../clauses/index.js';
import { TreeAsClause } from '../clauses/shared/brand.js';
import { isPlainData, isPlainObject, isPlainPrototype } from '../clauses/shared/objects.js';
import { isDbRef } from '../clauses/shared/values.js';
import { assertDepth, optionalList } from '../clauses/shared/walk.js';
import { modelClauses } from './clauses.js';
import { children, fieldsAt, heldAt, heldInLists, leavesOf, unwrap } from './schema-paths.js';

type Direction = 'decode' | 'encode';
type EncodedFilter<TModel extends z.ZodType<object>> = ObjFilter<z.input<TModel> extends object ? z.input<TModel> : never>;

export interface FilterCodecOptions<TModel extends z.ZodType<object>> {
	/**
	 * Paths a decoded filter may not reference: at the path, below it, through `$elemMatch`, or inside a parent compared
	 * whole. A parent with no field value (`$exists`, `$size`) stays allowed. Operators that name fields where they
	 * can't be checked (`$expr`, which may read an ancestor or the whole row, `$where`, `$jsonSchema`) are refused
	 * whenever this is set, trusted or not. `$text` is not refused, as in 1.x: it searches the fields of the
	 * collection's text index, which a forbidden path may be one of. Anything but a list, `undefined` or `null` (none) is a
	 * `TypeError` from `filterCodec`.
	 */
	forbiddenPaths?: readonly DotNotation<z.output<TModel> & object>[],
	/**
	 * The filter comes from outside, e.g. a request. Decoding then refuses operators that run code or
	 * pipelines, anything but plain data (`Date` and `RegExp` aside), and any object reached twice,
	 * which a later copy of the filter would multiply.
	 */
	untrusted?: boolean
}

/** A filter on `TModel`: decoded, its values are the model's output (`Date`); encoded, its input (an ISO string). */
export type FilterCodecSchema<TModel extends z.ZodType<object>> = z.ZodCodec<
	z.ZodType<EncodedFilter<TModel>, EncodedFilter<TModel>>,
	z.ZodType<ObjFilter<z.output<TModel>>, ObjFilter<z.output<TModel>>>
>;

/**
 * What a filter issue made from a `ClauseError` carries in its `params`: the error's code, and the dotted position in
 * the filter it refused (`''` for the filter whole), logical arms and `$elemMatch`/`$not` included, for a consumer
 * to map the refusal onto its own errors.
 */
export interface FilterIssueParams {
	clauseCode: ClauseErrorCode,
	clausePath: string
}

type Issues = z.core.ParsePayload['issues'];

/** What a text compared with a field may stand for. */
interface TextReading {
	/** The schemas that may hold this text and no other. */
	chosen: z.ZodType[],
	dates: z.ZodType[],
	/** The field may hold text, so one that reads as a date may be meant as it stands. */
	isText: boolean
}

const isoDateTime = z.iso.datetime({ offset: true });

const codeOperators: ReadonlySet<string> = new Set([
	'$accumulator',
	'$expr',
	'$function',
	'$graphLookup',
	'$jsonSchema',
	'$lookup',
	'$merge',
	'$out',
	'$where'
]);

/** How many arrays deep {@link convertValue} follows a single element; see there. */
const MAX_ARRAY_DEPTH = 32;

/** The schema types whose plain-object values {@link convertValue} converts key by key. */
const documentTypes: ReadonlySet<string> = new Set(['intersection', 'object', 'record', 'union']);

/** The schema types that hold a text of their own choosing. */
const chosenTextTypes: ReadonlySet<string> = new Set(['custom', 'enum', 'literal']);

/** The schema types taken to hold any text: a string of whatever format, and those that don't say what they hold. */
const textTypes: ReadonlySet<string> = new Set(['any', 'string', 'template_literal', 'transform', 'unknown']);

/** {@link textReading}'s results, per schema. */
const readingsCache = new WeakMap<z.ZodType, TextReading>();

/** {@link keepsScalars}' results, per schema. */
const scalarsCache = new WeakMap<z.ZodType, boolean>();

/** Whether `field` takes `value` as it stands on `direction`'s target side; an array field also takes one element. */
function accepts(field: z.ZodType, value: unknown, direction: Direction, arrays = 0): boolean {
	const def = field.def as z.core.$ZodTypeDef & Record<string, any>;

	if (def.type === 'array' && !Array.isArray(value)) return arrays < MAX_ARRAY_DEPTH && accepts(unwrap(def.element as z.ZodType), value, direction, arrays + 1);
	if (def.type === 'date' && direction === 'encode') return typeof value === 'string';
	if (def.type === 'pipe' && 'reverseTransform' in def) return (direction === 'decode' ? def.out : def.in as z.ZodType).safeParse(value).success;

	return field.safeParse(value).success;
}

function convert(field: z.ZodType, value: unknown, direction: Direction): { error?: string, value?: unknown } {
	const def = field.def as z.core.$ZodTypeDef & Record<string, any>;

	if (def.type === 'pipe' && 'reverseTransform' in def) {
		const result = direction === 'decode' ? z.safeDecode(field, value as never) : z.safeEncode(field, value as never);
		if (result.success) return { value: result.data };
		const done = (direction === 'decode' ? def.out : def.in) as z.ZodType;
		return done.safeParse(value).success ? { value } : { error: result.error.issues[0]?.message ?? 'Invalid value' };
	}

	if (def.type === 'date') {
		if (direction === 'encode') return value instanceof Date ? { value: value.toISOString() } : { value };
		if (value instanceof Date) return { value };
		return isoDateTime.safeParse(value).success ? { value: new Date(value as string) } : { error: 'Invalid ISO datetime' };
	}

	return { value };
}

/**
 * `value` converted by the first of `fields` that converts it cleanly and accepts the result, the way a
 * union parse takes its first matching option. When none does, the first field converts it and reports why.
 */
function convertByAny(fields: z.ZodType[], value: unknown, path: string[], issues: Issues, direction: Direction): unknown {
	if (fields.length === 0) return value;

	if (fields.length > 1) {
		for (const field of fields) {
			const tried: Issues = [];
			const converted = convertValue(field, value, path, tried, direction);
			if (tried.length === 0 && accepts(field, converted, direction)) return converted;
		}
	}

	return convertValue(fields[0]!, value, path, issues, direction);
}

/** `filter` with each value converted by its field's schema; a DBRef is a reference, which no field's codec converts. */
function convertFilter(model: z.ZodType, filter: FilterTree, issues: Issues, direction: Direction): ObjFilter<object> {
	return serialize(mapValues(filter as FilterTree<object>, () => true, ({ path, value }) => {
		if (isPlainObject(value) && isDbRef(value)) return value;

		const fields = fieldsAt(model, path.raw);
		const converted = keepsAsIs(fields, value) ? value : convertByAny(fields, value, path.raw.split('.'), issues, direction);

		return direction === 'decode' ? readDates(fieldsAt(model, path.raw, 'out'), converted) : converted;
	}));
}

/**
 * `value` converted by `field`. An array field takes a whole array or one element. An embedded document
 * compared whole has its codec and date leaves converted in place: Mongo matches a document by its exact
 * keys and their order, so nothing is stripped or reordered the way a Zod object parse would.
 */
function convertValue(field: z.ZodType, value: unknown, path: string[], issues: Issues, direction: Direction, arrays = 0): unknown {
	if (value === null || value === undefined || value instanceof RegExp) return value;
	if (isPlainObject(value) && isDbRef(value)) return value;

	const def = field.def as z.core.$ZodTypeDef & Record<string, any>;

	if (def.type === 'array') {
		const element = unwrap(def.element as z.ZodType);
		if (Array.isArray(value)) return value.map(item => convertValue(element, item, path, issues, direction));
		// One element, matched through the arrays it sits in. An array of itself (through z.lazy) has no
		// end: past a depth no document reaches, leave the value as it is.
		return arrays < MAX_ARRAY_DEPTH ? convertValue(element, value, path, issues, direction, arrays + 1) : value;
	}

	if (documentTypes.has(def.type) && typeof value === 'object' && isPlainPrototype(Object.getPrototypeOf(value))) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convertByAny(children(field, key), item, [...path, key], issues, direction)]));
	}

	const result = convert(field, value, direction);
	if (result.error) issues.push({ code: 'custom', input: value, message: result.error, path });
	return result.error ? value : result.value;
}

/**
 * `filter` decoded, with an issue for each path it references at or below a forbidden one, the keys of a value compared
 * whole included, each once, in order; then the conversions' issues.
 */
function decodeGuarded(model: z.ZodType, filter: FilterTree, forbidden: PathMatcher, issues: Issues): ObjFilter<object> {
	const found = new Map<string, FieldPath>();
	const add = (path: FieldPath) => {
		if (!found.has(path.raw)) found.set(path.raw, path);
	};

	for (const { path } of fieldConditions(filter)) {
		if (forbidden.matches(path)) add(path);
	}
	for (const { compared, path } of comparisons(filter, undefined, { expand: forbidden })) {
		if (compared) add(path);
	}

	const conversions: Issues = [];
	const decoded = convertFilter(model, filter, conversions, 'decode');

	for (const path of found.values()) {
		issues.push({ code: 'custom', input: filter, message: 'Filter references a forbidden field.', path: path.raw.split('.') });
	}
	issues.push(...conversions);
	return decoded;
}

/**
 * A Mongo filter on `model` as a Zod codec. Decoding parses the filter by the model ({@link modelClauses}), refusing
 * what the parse refuses (a mixed operator object, an unsafe or `$`-prefixed segment, an unknown operator, a key named
 * `__proto__` at its top), then turns each value that arrived as JSON back into what its field holds, by the field's
 * own codec, or an ISO string into a `Date` for a `z.date()` field or one that declares a date in a union, a pipe or a
 * tuple and no text beside it; `z.encode` goes the other way, but for those last. Fields without
 * either, nulls, DBRefs, paths the model doesn't declare and operators that don't take a field value pass through
 * unchanged. Whatever goes wrong reading a filter is an issue, never a throw, but a tree handed as one: that is the
 * code's mistake, a `TypeError`, as every parse throws it.
 */
export function filterCodec<TModel extends z.ZodType<object>>(model: TModel, options: FilterCodecOptions<TModel> = {}): FilterCodecSchema<TModel> {
	// The input as given, not a record's copy of it: a record parse drops a `__proto__` key without a word, and reads a
	// Map as `{}`, the filter that matches everything. The parse refuses both, and anything but a plain object.
	const shape = z.unknown().meta({ type: 'object' }) as unknown as z.ZodType<Record<string, unknown>, Record<string, unknown>>;
	const clauses = modelClauses(model);
	const forbidden = (optionalList(options.forbiddenPaths, { caller: 'filterCodec', name: 'forbiddenPaths' }) ?? []) as readonly string[];
	const forbiddenMatcher = forbidden.length > 0 ? clauses.pathMatcher(forbidden, { relation: 'within' }) : undefined;
	const guarded = (filter: Record<string, unknown>, payload: z.core.ParsePayload, read: () => Record<string, unknown>): Record<string, unknown> => {
		try {
			return read();
		} catch (error) {
			// A tree handed as a filter is code's mistake, not the input's: it throws, as every parse does.
			if (error instanceof TreeAsClause) throw new TreeAsClause(`filterCodec: ${error.message.replace(/^parseFilter: /, '')}`);

			const message = isClauseError(error) ? error.message : `The filter could not be read: ${error instanceof Error ? error.message : String(error)}`;
			const path = isClauseError(error) && error.path !== '' ? error.path.split('.') : [];

			payload.issues.push({ code: 'custom', input: filter, message, path, ...(isClauseError(error) && { params: { clauseCode: error.code, clausePath: error.path } satisfies FilterIssueParams }) });
			return filter;
		}
	};

	return z.codec(shape, shape, {
		decode: (filter, payload) => guarded(filter, payload, () => {
			// Plain data first: it refuses a sparse list by its keys, before any walk by index.
			if (options.untrusted && !isPlainData(filter, codeOperators)) {
				payload.issues.push({ code: 'custom', input: filter, message: 'Filter contains a forbidden operator or value.' });
				return filter;
			}

			assertDepth(filter);

			const tree = clauses.parseFilter(filter);

			if (!forbiddenMatcher) return convertFilter(model, tree, payload.issues, 'decode') as Record<string, unknown>;

			if (namesFieldsUnchecked(tree)) {
				payload.issues.push({ code: 'custom', input: filter, message: 'Filter references fields through an operator forbiddenPaths cannot check.' });
				return filter;
			}

			return decodeGuarded(model, tree, forbiddenMatcher, payload.issues) as Record<string, unknown>;
		}),
		encode: (filter, payload) => guarded(filter, payload, () => convertFilter(model, clauses.parseFilter(filter), payload.issues, 'encode') as Record<string, unknown>)
	}) as unknown as FilterCodecSchema<TModel>;
}

function isList(field: z.ZodType): boolean {
	return field.def.type === 'array' || field.def.type === 'tuple';
}

/**
 * Whether converting `value` by any of `fields` would return it unchanged, without walking it: no field,
 * or a value that isn't an object on fields that convert none (see {@link keepsScalars}).
 */
function keepsAsIs(fields: z.ZodType[], value: unknown): boolean {
	if (fields.length === 0) return true;
	if (value !== null && typeof value === 'object') return false;
	for (const field of fields) {
		if (!keepsScalars(field)) return false;
	}
	return true;
}

/**
 * Whether {@link convertValue} returns any value that isn't an object unchanged on `field`, with no issue:
 * it converts one only on a date or a codec, also as an array's element.
 */
function keepsScalars(field: z.ZodType, depth = 0): boolean {
	// Only a field's own answer is cached: one below it holds at its depth, which another path may not share.
	const cached = depth === 0 ? scalarsCache.get(field) : undefined;
	if (cached !== undefined) return cached;

	const def = field.def as z.core.$ZodTypeDef & Record<string, any>;
	const isKept = def.type === 'array'
		// An array of itself (through z.lazy) has no end: past the depth convertValue goes to, it keeps them.
		? depth >= MAX_ARRAY_DEPTH || keepsScalars(unwrap(def.element as z.ZodType), depth + 1)
		: def.type !== 'date' && !(def.type === 'pipe' && 'reverseTransform' in def);

	if (depth === 0) scalarsCache.set(field, isKept);
	return isKept;
}

/** `leaf`, or, of a codec, the leaves of what it makes; {@link leavesOf} tells no more of one that has no end. */
function madeBy(leaf: z.ZodType, depth = 0): z.ZodType[] {
	const def = leaf.def as z.core.$ZodTypeDef & Record<string, any>;

	if (def.type !== 'pipe') return [leaf];

	const made = depth < MAX_ARRAY_DEPTH ? leavesOf(def.out as z.ZodType) : undefined;

	return made ? made.flatMap(held => madeBy(held, depth + 1)) : [z.unknown()];
}

/** Whether `filter` names fields where forbiddenPaths can't check them: in an `$expr`, a `$where` or a `$jsonSchema`. */
function namesFieldsUnchecked(filter: FilterTree): boolean {
	let found = false;

	walkClauses(filter, 'all', RootContext, undefined, (clause) => {
		if (clause.kind === 'expr' || (clause.kind === 'operator' && (clause.op === '$where' || clause.op === '$jsonSchema'))) found = true;
	});

	return found;
}

/** `text` as the date it stands for on `fields`, or as it is where it stands for none, or one of them may hold it as text. */
function readDate(fields: z.ZodType[], text: string): unknown {
	const readings = fields.map(textReading);

	if (readings.some(({ isText }) => isText)) return text;

	try {
		for (const field of readings.flatMap(({ dates }) => dates)) {
			const { value } = convert(field, text, 'decode');

			if (value instanceof Date) return readings.some(({ chosen }) => chosen.some(held => held.safeParse(text).success)) ? text : value;
		}
	} catch {
		// A function of the model's own that throws, or is asynchronous, tells no date.
	}
	return text;
}

/**
 * `value`, converted by {@link convertByAny}, with the dates that leaves as text read too: those a union, a pipe or a
 * tuple of `fields` declares. What isn't clearly one stays as it is, without an issue.
 */
function readDates(fields: z.ZodType[], value: unknown): unknown {
	if (fields.length === 0) return value;
	if (typeof value === 'string') return readDate(fields, value);

	if (Array.isArray(value)) {
		let lists = fields;

		// In a list of lists, a value whose items are no lists is one of the lists it holds, at any place of it.
		if (!value.some(Array.isArray)) {
			for (let depth = 0; depth < MAX_ARRAY_DEPTH; depth++) {
				const items = heldInLists(lists);

				if (items.length === 0 || !items.every(isList)) break;
				lists = items;
			}
		}
		return value.map((item, index) => readDates(heldAt(lists, String(index)), item));
	}

	if (!isPlainObject(value) || isDbRef(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, readDates(heldAt(fields, key), item)]));
}

function textReading(field: z.ZodType): TextReading {
	let reading = readingsCache.get(field);

	if (!reading) {
		const leaves = leavesOf(field);

		reading = { chosen: [], dates: [], isText: !leaves };

		for (const leaf of leaves ?? []) {
			for (const held of madeBy(leaf)) {
				if (held.def.type === 'date') reading.dates.push(leaf);
				else if (textTypes.has(held.def.type)) reading.isText = true;
				else if (chosenTextTypes.has(held.def.type)) reading.chosen.push(held);
			}
		}
		readingsCache.set(field, reading);
	}
	return reading;
}
