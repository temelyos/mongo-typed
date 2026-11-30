import type { FieldPath } from '../path.js';

import { ClauseError } from '../errors.js';
import { isUnsafeKey } from '../unsafe-keys.js';
import { isPlainObject, joinPath, ownEntries, Plain } from './objects.js';
import { sparseList } from './walk.js';

/** How a value is read below its path: an object of keys, a list of elements, or a value of its own. */
export type ValueKind = 'array' | 'leaf' | 'object';

const numericTypes: ReadonlySet<string> = new Set(['Decimal128', 'Double', 'Int32', 'Long']);
/** A DBRef's keys: `$ref`, `$id` and `$db`. */
export const DbRefKeys: ReadonlySet<string> = new Set(['$db', '$id', '$ref']);

/** A number exactly, as a fraction, or one of the values no fraction is. */
type ExactNumber = '-infinity' | 'infinity' | 'nan' | { denominator: bigint, numerator: bigint };

/**
 * Refuses a geospatial operand's value where it names a key no field may have: `__proto__`, `constructor` or
 * `prototype`, or a `$`-prefixed key outside a DBRef, at any depth. `operatorKeys` are `$` keys its own top level may
 * hold (`$geometry`); `path` is where it sits, for the error. Every other value a clause stores or compares is data,
 * whatever its keys: no parse reads inside it.
 */
export function assertGeoLiteral(value: unknown, path: string, operatorKeys: ReadonlySet<string> = new Set(), seen: object[] = [], checked = new WeakSet<object>()): void {
	if (valueKind(value) === 'leaf' && !(isPlainObject(value) && isDbRef(value))) return;
	if (seen.includes(value as object)) throw new ClauseError('NotPlainData', path, `The value at '${path}' holds itself`);
	if (checked.has(value as object)) return;

	seen.push(value as object);

	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			if (!Object.hasOwn(value, index)) throw sparseList(path, index);
			assertGeoLiteral(value[index], joinPath(path, String(index)), undefined, seen, checked);
		}
	} else {
		const isRef = isDbRef(value as object);

		for (const [key, item] of ownEntries(value as object)) {
			const at = joinPath(path, key);

			if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', at, `The value at '${path}' names '${key}', which no field may be named`);
			if (key.startsWith('$') && !(isRef && DbRefKeys.has(key)) && !operatorKeys.has(key)) {
				throw new ClauseError('OperatorSegment', at, `The dollar ($) prefixed field '${key}' in '${at}' is not valid in a value`);
			}

			assertGeoLiteral(item, at, undefined, seen, checked);
		}
	}

	seen.pop();
	checked.add(value as object);
}

/** Refuses a row's `_id` at `path` that mongod refuses whole: a list or a regex (a BSON one too). */
export function assertIdKind(id: unknown, path = '_id'): void {
	if (Array.isArray(id)) throw new ClauseError('InvalidClause', path, "The '_id' value cannot be of type array");
	if (isRegex(id)) throw new ClauseError('InvalidClause', path, "The '_id' value cannot be of type regex");
}

/**
 * Refuses a `$`-prefixed key in `value`, at any depth, at `path`, which lies at or below a row's `_id`: mongod stores
 * no such key there, though it does anywhere else in a value. A DBRef's keys alone may sit there, as mongod checks them
 * (its probes): `$ref` (a string), `$id` straight after it, then `$db` (a string) straight after that, if any; fields
 * may follow them. `asUpdate`, as an update stores the row (an upsert's seed too), also lets fields come before them
 * and holds the `$id` to this rule; an insert stores the DBRef keys first only, its `$id` as it is. A node held more
 * than once is checked once.
 */
export function assertIdValue(value: unknown, path: string, asUpdate = true, checked = new WeakSet<object>()): void {
	if (Array.isArray(value)) {
		if (checked.has(value)) return;
		checked.add(value);
		for (const [index, item] of value.entries()) assertIdValue(item, joinPath(path, String(index)), asUpdate, checked);
		return;
	}
	if (!isPlainObject(value) || isBsonValue(value) || checked.has(value)) return;
	checked.add(value);

	const keys = Object.keys(value);

	for (const [index, key] of keys.entries()) {
		const at = joinPath(path, key);

		if (key.startsWith('$') && !isIdDbRefKey(value, keys, index, asUpdate)) throw new ClauseError('OperatorSegment', at, `_id fields may not contain '$'-prefixed fields: ${key} is not valid for storage.`);
		if (!key.startsWith('$') || (key === '$id' && asUpdate)) assertIdValue(value[key], at, asUpdate, checked);
	}
}

/**
 * Refuses a value at `path` that a parse would read as something other than a value of its own: the elements of `$in`
 * and `$nin`, which mongod refuses as an operator object (its first key `$`-prefixed, unless it holds `$ref` and `$id`).
 */
export function assertInValue(value: unknown, path: string): void {
	if (isOperatorObject(value)) throw new ClauseError('InvalidOperand', path, 'cannot nest $ under $in');
}

/**
 * Refuses an element `$push` or `$addToSet` adds at `path`, where the path lies in the row's `_id`: at the `_id` itself,
 * which would be a list, as mongod refuses it whatever the row; below it, an element holding a `$` key (see
 * {@link assertIdValue}).
 */
export function assertPushedValue(path: FieldPath, value: unknown, at = path.raw): void {
	if (path.segments[0]?.text !== '_id') return;
	if (path.segments.length === 1) throw new ClauseError('InvalidClause', path.raw, "After applying the update to the document, the field '_id' was found to be an array or array descendant.");
	assertIdValue(value, at);
}

/**
 * Refuses a field `row`, a row stored whole at `at`, may not hold at its top: one named `__proto__`, `constructor` or
 * `prototype`, or `$`-prefixed (which a replacement may not hold); and in its `_id`, see {@link assertIdValue}.
 */
export function assertRowFields(row: object, at: string, asUpdate: boolean): void {
	for (const [key, item] of ownEntries(row)) {
		const path = joinPath(at, key);

		if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', path, `A document may not name a field '${key}'`);
		if (key.startsWith('$')) throw new ClauseError('OperatorSegment', path, `The dollar ($) prefixed field '${key}' in '${key}' is not valid for storage`);
		if (key === '_id') {
			assertIdKind(item, path);
			assertIdValue(item, path, asUpdate);
		}
	}
}

/**
 * Refuses `value`, stored at `path` of a row, where the path lies in the row's `_id`: a list or a regex as the `_id`
 * itself (see {@link assertIdKind}), a `$` key anywhere in it (see {@link assertIdValue}).
 */
export function assertRowValue(path: FieldPath, value: unknown, at = path.raw, asUpdate = true): void {
	if (path.segments[0]?.text !== '_id') return;
	if (path.segments.length === 1) assertIdKind(value, at);
	assertIdValue(value, at, asUpdate);
}

/** The name of a BSON class's instance (`Long`, `ObjectId`, ...), which it carries from its prototype. */
export function bsonClass(value: unknown): string | undefined {
	if (value === null || typeof value !== 'object' || !isBsonValue(value)) return undefined;

	const type = (value as { _bsontype?: unknown })._bsontype;

	return typeof type === 'string' ? type : undefined;
}

function exactDecimal(text: string): ExactNumber | undefined {
	if (/^[+-]?nan$/i.test(text)) return 'nan';
	if (/^[+-]?inf(inity)?$/i.test(text)) return text.startsWith('-') ? '-infinity' : 'infinity';

	const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);

	if (!match) return undefined;

	const [, sign, whole = '', fraction = '', exponent = '0'] = match;
	const scale = Number(exponent) - fraction.length;
	const digits = BigInt(`${sign}${whole}${fraction}` === sign ? '0' : `${sign}${whole}${fraction}`);

	return scale >= 0 ? { denominator: 1n, numerator: digits * 10n ** BigInt(scale) } : { denominator: 10n ** BigInt(-scale), numerator: digits };
}

function exactDouble(number: number): ExactNumber {
	const view = new DataView(new ArrayBuffer(8));

	view.setFloat64(0, number);

	const bits = view.getBigUint64(0);
	const sign = bits >> 63n === 1n ? -1n : 1n;
	const biased = Number((bits >> 52n) & 0x7FFn);
	const fraction = bits & 0xF_FFFF_FFFF_FFFFn;
	const mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
	const exponent = (biased === 0 ? 1 : biased) - 1075;

	return exponent >= 0
		? { denominator: 1n, numerator: sign * mantissa * 2n ** BigInt(exponent) }
		: { denominator: 2n ** BigInt(-exponent), numerator: sign * mantissa };
}

/**
 * `value` as an exact number, when it is a number: a double by its binary fraction, a bigint or `Long` as the integer
 * it is, a `Decimal128` by its decimal digits. Never through a double, which would make 2^53 + 1 and 2^53 one.
 */
function exactNumber(value: unknown): ExactNumber | undefined {
	if (typeof value === 'bigint') return { denominator: 1n, numerator: value };

	const type = typeof value === 'number' ? 'number' : bsonClass(value);

	if (type === 'Long') return { denominator: 1n, numerator: BigInt(String(value)) };
	if (type === 'Decimal128') return exactDecimal(String(value));
	if (type !== 'number' && type !== 'Double' && type !== 'Int32') return undefined;

	const number = type === 'number' ? value as number : Number((value as { valueOf(): unknown }).valueOf());

	if (Number.isNaN(number)) return 'nan';
	if (!Number.isFinite(number)) return number > 0 ? 'infinity' : '-infinity';

	return exactDouble(number);
}

/**
 * Whether `value`, a plain object, holds both `$ref` and `$id`, in any order and beside any keys: mongod compares one
 * as a value where it would otherwise read operators.
 */
export function holdsDbRefKeys(value: object): boolean {
	return Object.hasOwn(value, '$ref') && Object.hasOwn(value, '$id');
}

/** The whole number `value` is, when it is one: a number, a bigint, or a BSON `Int32`, `Long`, `Double` or `Decimal128`. */
export function integerValue(value: unknown, options: { doubles?: boolean } = {}): number | undefined {
	if (options.doubles === false && bsonClass(value) === 'Double') return undefined;

	const number = numericValue(value);

	return number !== undefined && Number.isInteger(number) ? number : undefined;
}

/** A BSON class's instance, which carries `_bsontype` from its prototype; a document holding that key itself is not one. */
export function isBsonValue(value: object): boolean {
	return '_bsontype' in value && !Object.hasOwn(value, '_bsontype');
}

/**
 * A DBRef written as a document: `$ref` and `$id`, and `$db` beside them, nothing else. MongoDB reads one as a value;
 * an object holding anything more is walked as any other, its `$` keys refused.
 */
export function isDbRef(value: object): boolean {
	const keys = Object.keys(value);

	return Object.hasOwn(value, '$ref') && Object.hasOwn(value, '$id') && keys.length <= 3 && keys.every(key => DbRefKeys.has(key));
}

/** Whether `keys[index]` of `value`, in a row's `_id`, is a DBRef's key in its place: see {@link assertIdValue}. */
function isIdDbRefKey(value: Plain, keys: readonly string[], index: number, asUpdate: boolean): boolean {
	const ref = keys.indexOf('$ref');
	const isRef = ref >= 0 && typeof value['$ref'] === 'string' && keys[ref + 1] === '$id' && (asUpdate || ref === 0);

	switch (keys[index]) {
		case '$db': return isRef && index === ref + 2 && typeof value['$db'] === 'string';
		case '$id': return isRef && index === ref + 1;
		case '$ref': return isRef;
		default: return false;
	}
}

/**
 * Whether `value` reads as operators where a filter takes a value, as mongod's `isExpressionDocument` reads it: a plain
 * object whose first key starts with `$`, unless it holds both `$ref` and `$id`.
 */
function isOperatorObject(value: unknown): boolean {
	if (!isPlainObject(value) || isBsonValue(value)) return false;

	const [first] = Object.keys(value);

	return first !== undefined && first.startsWith('$') && !holdsDbRefKeys(value);
}

/** A regular expression: a `RegExp` or a BSON `BSONRegExp`. */
export function isRegex(value: unknown): boolean {
	return value instanceof RegExp || bsonClass(value) === 'BSONRegExp';
}

/**
 * Whether `a` and `b` are one number as mongod compares them, whatever their BSON width: exactly, so `Long(2^53 + 1)`
 * and the double 2^53 differ, as do `Decimal128('0.1')` and the double 0.1; `-0` is `0`, and NaN is NaN. `undefined`
 * when either isn't a number.
 */
export function isSameNumber(a: unknown, b: unknown): boolean | undefined {
	const left = exactNumber(a);
	const right = exactNumber(b);

	if (left === undefined || right === undefined) return undefined;
	if (typeof left === 'string' || typeof right === 'string') return left === right;

	return left.numerator * right.denominator === right.numerator * left.denominator;
}

/** The number `value` is as MongoDB compares numbers: a number, a bigint, or a BSON numeric, whatever its width. */
export function numericValue(value: unknown): number | undefined {
	if (typeof value === 'number') return value;
	if (typeof value === 'bigint') return Number(value);

	const type = bsonClass(value);

	if (type === undefined || !numericTypes.has(type)) return undefined;

	const number = type === 'Long' || type === 'Decimal128' ? Number(String(value)) : Number((value as { valueOf(): unknown }).valueOf());

	return Number.isNaN(number) && !/nan/i.test(String(value)) ? undefined : number;
}

/** How `value` is read below its path. A DBRef, a `Date`, a regex and every BSON value are values of their own. */
export function valueKind(value: unknown): ValueKind {
	if (Array.isArray(value)) return 'array';
	if (isPlainObject(value) && !isDbRef(value) && !isBsonValue(value)) return 'object';

	return 'leaf';
}
