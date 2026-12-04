import { isPlainObject } from './shared/objects.js';
import { bsonClass, isSameNumber } from './shared/values.js';

/** How two strings compare as one under a collation. */
export type BsonEquals = (left: unknown, right: unknown) => boolean;

/** How two values of one BSON class compare: `isShaped`, whether a value holds the fields `compare` reads, as bson 7's does. */
interface BsonRule {
	compare(a: Fields, b: Fields, strictness: Strictness): boolean,
	isShaped(value: Fields): boolean
}

/** A field of a BSON value, read by name. */
type Fields = Readonly<Record<string, unknown>>;

/**
 * How strictly two values are compared:
 * - `bson`, as MongoDB compares them: numbers by value whatever their width, an object's keys in order (a `Map` as the
 *   document of its entries), strings by a collation's `equals` when given;
 * - `sent`, as `bson`, each value as the driver sends it: `undefined` as null, its `ignoreUndefined` off by default;
 * - `sentOmitting`, as `sent`, but a key holding `undefined` left out, as bson writes a DBRef's `$id` and fields at
 *   any depth;
 * - `value`, as one value read in memory: deep, an object's keys in any order, a key holding `undefined` as absent;
 * - `write`, as what a store keeps: BSON types (`1` and `Long(1)` differ), prototypes and key order all count.
 */
type Strictness = 'bson' | 'sent' | 'sentOmitting' | 'value' | 'write';

/**
 * How two values of one BSON class compare, as mongod compares them, by every part it compares: for each class whose
 * `equals` or `toJSON` leaves a part out, or that has neither. A value not shaped as bson 7's is left to its `equals`.
 */
const bsonRules: Readonly<Record<string, BsonRule>> = {
	// Its `toJSON` gives the bytes alone: mongod compares the length, the subtype, then the bytes. A UUID is one too.
	Binary: {
		compare: (a, b) => {
			const [left, right] = [binaryOf(a)!, binaryOf(b)!];

			return left.subType === right.subType && isSameBytes(left.bytes, right.bytes);
		},
		isShaped: value => binaryOf(value) !== undefined
	},
	BSONRegExp: {
		compare: (a, b) => a['pattern'] === b['pattern'] && a['options'] === b['options'],
		isShaped: value => typeof value['pattern'] === 'string' && typeof value['options'] === 'string'
	},
	BSONSymbol: {
		compare: (a, b) => a['value'] === b['value'],
		isShaped: value => typeof value['value'] === 'string'
	},
	// Code with a scope is a type of its own: code alone and code with a scope never compare as one.
	Code: {
		compare: (a, b, strictness) => a['code'] === b['code'] && ((a['scope'] ?? null) === null ? (b['scope'] ?? null) === null : (b['scope'] ?? null) !== null && isSame(a['scope'], b['scope'], strictness)),
		isShaped: value => typeof value['code'] === 'string'
	},
	DBRef: {
		// bson writes a DBRef's `$id` and fields with its `ignoreUndefined` on, whatever the driver's.
		compare: (a, b, strictness) => {
			const inner = strictness === 'sent' ? 'sentOmitting' : strictness;

			return a['collection'] === b['collection'] && a['db'] === b['db'] && isSame(a['oid'], b['oid'], inner) && isSame(a['fields'] ?? {}, b['fields'] ?? {}, inner);
		},
		isShaped: value => typeof value['collection'] === 'string' && value['oid'] !== undefined && (value['db'] === undefined || typeof value['db'] === 'string')
	},
	// No fields: every value of one is the same.
	MaxKey: { compare: () => true, isShaped: () => true },
	MinKey: { compare: () => true, isShaped: () => true },
	Timestamp: {
		compare: (a, b) => a['t'] === b['t'] && a['i'] === b['i'],
		isShaped: value => typeof value['t'] === 'number' && typeof value['i'] === 'number'
	}
};

/** A BSON Binary's subtype and bytes, as bson 7 holds them (`sub_type`, and `buffer` up to `position`). */
function binaryOf(value: Fields): undefined | { bytes: Uint8Array, subType: number } {
	const { buffer, position, sub_type: subType } = value;

	if (typeof subType !== 'number' || typeof position !== 'number' || !(buffer instanceof Uint8Array)) return undefined;

	return { bytes: buffer.subarray(0, position), subType };
}

/**
 * The fields of `value` as a document, in order: a plain object's, or but for `value` and `write` a `Map`'s whose keys
 * are all strings (the driver refuses any other); `undefined` for anything else.
 */
function documentEntries(value: object, strictness: Strictness): [string, unknown][] | undefined {
	const isDocumentMap = value instanceof Map && strictness !== 'value' && strictness !== 'write' && [...value.keys()].every(key => typeof key === 'string');
	const entries = isPlainObject(value) ? Object.keys(value).map((key): [string, unknown] => [key, value[key]]) : isDocumentMap ? [...(value as Map<string, unknown>)] : undefined;

	return strictness === 'sentOmitting' ? entries?.filter(([, item]) => item !== undefined) : entries;
}

function isSame(a: unknown, b: unknown, strictness: Strictness, equals?: BsonEquals): boolean {
	const isSent = strictness === 'sent' || strictness === 'sentOmitting';

	// The driver sends undefined as null: one is the same as the other, and as nothing else.
	if (isSent && (a === undefined || b === undefined)) return (a ?? null) === (b ?? null);
	if (strictness === 'bson' || isSent) {
		if (equals && typeof a === 'string' && typeof b === 'string') return equals(a, b);

		// mongod compares numbers by value whatever their width: 1, Long(1), Double(1) and Decimal128('1.0') are one.
		const number = isSameNumber(a, b);

		if (number !== undefined) return number;
	}

	if (Object.is(a, b) || (strictness !== 'write' && a === b)) return true;
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => isSame(value, b[index], strictness, equals));
	if (strictness === 'write' && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;

	if (strictness === 'value' && (isPlainObject(a) || isPlainObject(b))) {
		if (!isPlainObject(a) || !isPlainObject(b)) return false;

		const keys = Object.keys(a).filter(key => a[key] !== undefined);
		const others = Object.keys(b).filter(key => b[key] !== undefined);

		return keys.length === others.length && keys.every(key => Object.hasOwn(b, key) && isSame(a[key], b[key], strictness));
	}

	const left = documentEntries(a, strictness);
	const right = documentEntries(b, strictness);

	if (left || right) {
		if (!left || !right) return false;

		return left.length === right.length && left.every(([key, value], index) => key === right[index]![0] && isSame(value, right[index]![1], strictness, equals));
	}

	return isSameLeaf(a, b, strictness);
}

/**
 * Whether `a` and `b` are one value as MongoDB compares them: numbers exactly by value, whatever their BSON width; an
 * object's keys in order, so `{ p, q }` and `{ q, p }` differ, a `Map` read as the document of its entries; dates by
 * time; regexes by source and flags; bytes by content; values of one class by their `equals`; and two strings by
 * `equals`, the collection's collation, when given.
 */
export function isSameBson(a: unknown, b: unknown, equals?: BsonEquals): boolean {
	return isSame(a, b, 'bson', equals);
}

/** Whether two views hold the same bytes. */
function isSameBytes(a: ArrayBufferView, b: ArrayBufferView): boolean {
	if (a.byteLength !== b.byteLength) return false;

	const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
	const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

	return left.every((byte, index) => byte === right[index]);
}

/**
 * Two values that are neither lists nor plain objects: dates by time, regexes by source and flags, bytes by content,
 * a BSON class's values by its rule (see `bsonRules`), then by its `equals`.
 */
function isSameLeaf(a: object, b: object, strictness: Strictness): boolean {
	if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
	if (a instanceof RegExp || b instanceof RegExp) return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
	if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) return ArrayBuffer.isView(a) && ArrayBuffer.isView(b) && isSameBytes(a, b);

	const type = bsonClass(a);
	const rule = type !== undefined && type === bsonClass(b) ? bsonRules[type] : undefined;

	if (rule?.isShaped(a as Fields) && rule.isShaped(b as Fields)) return rule.compare(a as Fields, b as Fields, strictness);
	if (Object.getPrototypeOf(a) === Object.getPrototypeOf(b) && typeof (a as { equals?: unknown }).equals === 'function') return (a as { equals(other: unknown): boolean }).equals(b);
	// What a store keeps of a value with no `equals` is unknown: only the same object is the same write.
	if (strictness === 'write') return false;

	const toJson = (value: object) => (value as { toJSON?: () => unknown }).toJSON;

	return typeof toJson(a) === 'function' && typeof toJson(b) === 'function' && isSame(toJson(a)!.call(a), toJson(b)!.call(b), 'value');
}

/**
 * Whether `a` and `b` reach mongod as one value: `isSameBson` of what the driver sends, `undefined` sent as null
 * (in a list or as an object's key alike), so `{ a: undefined }` and `{ a: null }` are one and `{}` another; a `Map`
 * of string keys as the document of its entries. A DBRef's `$id` and fields are the exception: bson leaves a key
 * holding `undefined` out of them, so there `{ x: undefined }` and `{}` are one and `{ x: null }` another.
 */
export function isSameSent(a: unknown, b: unknown, equals?: BsonEquals): boolean {
	return isSame(a, b, 'sent', equals);
}

/** Whether `a` and `b` are one value, compared deeply; an object's keys in any order. */
export function isSameValue(a: unknown, b: unknown): boolean {
	return isSame(a, b, 'value');
}

/**
 * Whether `a` and `b` write one value: what a store keeps of each is the same, BSON types and key order included, so
 * `1` and `Long(1)` differ, and `{ p, q }` and `{ q, p }` do.
 */
export function isSameWrite(a: unknown, b: unknown): boolean {
	return isSame(a, b, 'write');
}
