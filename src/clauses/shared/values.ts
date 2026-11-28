import { ClauseError } from '../errors.js';
import { isUnsafeKey } from '../unsafe-keys.js';
import { isPlainObject, joinPath, ownEntries } from './objects.js';

/** How a value is read below its path: an object of keys, a list of elements, or a value of its own. */
export type ValueKind = 'array' | 'leaf' | 'object';

const numericTypes: ReadonlySet<string> = new Set(['Decimal128', 'Double', 'Int32', 'Long']);
const dbRefKeys: ReadonlySet<string> = new Set(['$db', '$id', '$ref']);

/**
 * Refuses a value a clause stores or compares whole where it names a key no field may have: `__proto__`,
 * `constructor` or `prototype`, or a `$`-prefixed key outside a DBRef, at any depth. `operatorKeys` are `$` keys the
 * value's own top level may hold (a geospatial operand's `$geometry`), or `true` for any at any depth (a value an expression
 * takes in `$literal`). `path` is where the value sits, for the error.
 */
export function assertLiteral(value: unknown, path: string, operatorKeys: ReadonlySet<string> | true = new Set(), seen: object[] = []): void {
	if (valueKind(value) === 'leaf' && !(isPlainObject(value) && isDbRef(value))) return;
	if (seen.includes(value as object)) throw new ClauseError('NotPlainData', path, `The value at '${path}' holds itself`);

	seen.push(value as object);

	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) assertLiteral(item, joinPath(path, String(index)), operatorKeys === true ? true : undefined, seen);
	} else {
		const isRef = isDbRef(value as object);

		for (const [key, item] of ownEntries(value as object)) {
			const at = joinPath(path, key);

			if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', at, `The value at '${path}' names '${key}', which no field may be named`);
			if (key.startsWith('$') && !(isRef && dbRefKeys.has(key)) && operatorKeys !== true && !operatorKeys.has(key)) {
				throw new ClauseError('OperatorSegment', at, `The dollar ($) prefixed field '${key}' in '${at}' is not valid in a value`);
			}

			assertLiteral(item, at, operatorKeys === true ? true : undefined, seen);
		}
	}

	seen.pop();
}

/** The name of a BSON class's instance (`Long`, `ObjectId`, ...), which it carries from its prototype. */
export function bsonClass(value: unknown): string | undefined {
	if (value === null || typeof value !== 'object' || !isBsonValue(value)) return undefined;

	const type = (value as { _bsontype?: unknown })._bsontype;

	return typeof type === 'string' ? type : undefined;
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

/** A DBRef written as a document: `$ref` and `$id`, with `$db` and fields of its own beside them. MongoDB reads one as a value. */
export function isDbRef(value: object): boolean {
	if (!Object.hasOwn(value, '$ref') || !Object.hasOwn(value, '$id')) return false;

	return Object.keys(value).every(key => !key.startsWith('$') || dbRefKeys.has(key));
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
