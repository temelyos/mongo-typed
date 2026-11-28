import { isPlainObject } from './shared/objects.js';
import { isSameNumber } from './shared/values.js';

/** How two strings compare as one under a collation. */
export type BsonEquals = (left: unknown, right: unknown) => boolean;

/**
 * Whether `a` and `b` are one value as MongoDB compares them: numbers exactly by value, whatever their BSON width; an
 * object's keys in order, so `{ p, q }` and `{ q, p }` differ; dates by time; regexes by source and flags; bytes by
 * content; values of one class by their `equals`; and two strings by `equals`, the collection's collation, when given.
 */
export function isSameBson(a: unknown, b: unknown, equals?: BsonEquals): boolean {
	if (equals && typeof a === 'string' && typeof b === 'string') return equals(a, b);

	// mongod compares numbers by value whatever their width: 1, Long(1), Double(1) and Decimal128('1.0') are one.
	const isSame = isSameNumber(a, b);

	if (isSame !== undefined) return isSame;
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => isSameBson(value, b[index], equals));

	if (isPlainObject(a) && isPlainObject(b)) {
		const keys = Object.keys(a);
		const others = Object.keys(b);

		return keys.length === others.length && keys.every((key, index) => key === others[index] && isSameBson(a[key], b[key], equals));
	}

	return isSameValue(a, b);
}

/** Whether `a` and `b` are one value, compared deeply; an object's keys in any order. */
export function isSameValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b) || a === b) return true;
	if (a === undefined || b === undefined) return false;
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => isSameValue(value, b[index]));

	if (isPlainObject(a) || isPlainObject(b)) {
		if (!isPlainObject(a) || !isPlainObject(b)) return false;

		const keys = Object.keys(a).filter(key => a[key] !== undefined);
		const others = Object.keys(b).filter(key => b[key] !== undefined);

		return keys.length === others.length && keys.every(key => Object.hasOwn(b, key) && isSameValue(a[key], b[key]));
	}

	if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
	if (a instanceof RegExp || b instanceof RegExp) return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;

	if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
		if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b) || a.byteLength !== b.byteLength) return false;

		const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
		const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

		return left.every((byte, index) => byte === right[index]);
	}

	if (Object.getPrototypeOf(a) === Object.getPrototypeOf(b) && typeof (a as { equals?: unknown }).equals === 'function') return (a as { equals(other: unknown): boolean }).equals(b);

	const toJson = (value: object) => (value as { toJSON?: () => unknown }).toJSON;

	return typeof toJson(a) === 'function' && typeof toJson(b) === 'function' && isSameValue(toJson(a)!.call(a), toJson(b)!.call(b));
}

/**
 * Whether `a` and `b` write one value: what a store keeps of each is the same, BSON types and key order included, so
 * `1` and `Long(1)` differ, and `{ p, q }` and `{ q, p }` do.
 */
export function isSameWrite(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => isSameWrite(value, b[index]));
	if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;

	if (isPlainObject(a) && isPlainObject(b)) {
		const keys = Object.keys(a);
		const others = Object.keys(b);

		return keys.length === others.length && keys.every((key, index) => key === others[index] && isSameWrite(a[key], b[key]));
	}

	if (a instanceof Date) return Object.is(a.getTime(), (b as Date).getTime());
	if (a instanceof RegExp) return a.source === (b as RegExp).source && a.flags === (b as RegExp).flags;

	return typeof (a as { equals?: unknown }).equals === 'function' && (a as { equals(other: unknown): boolean }).equals(b);
}
