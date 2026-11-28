import { ClauseError } from './errors.js';
import { isPlainObject, joinPath, ownEntries } from './helpers.js';
import { isUnsafeKey } from './unsafe-keys.js';

/**
 * Refuses a value a clause stores or compares whole where it names a key no field may have: `__proto__`,
 * `constructor` or `prototype`, or a `$`-prefixed key outside a DBRef. Walks plain objects and arrays; anything else
 * is a value of its own. `path` is where the value sits, for the error.
 */
export function assertLiteral(value: unknown, path: string, seen: object[] = []): void {
	if (value === null || typeof value !== 'object') return;
	if (!Array.isArray(value) && !isPlainObject(value)) return;
	if (seen.includes(value)) throw new ClauseError('NotPlainData', path, `The value at '${path}' holds itself`);

	seen.push(value);

	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) assertLiteral(item, joinPath(path, String(index)), seen);
	} else {
		const isRef = isDbRef(value);

		for (const [key, item] of ownEntries(value)) {
			const at = joinPath(path, key);

			if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', at, `The value at '${path}' names '${key}', which no field may be named`);
			if (key.startsWith('$') && !(isRef && (key === '$ref' || key === '$id' || key === '$db'))) {
				throw new ClauseError('OperatorSegment', at, `The dollar ($) prefixed field '${key}' in '${at}' is not valid in a value`);
			}

			assertLiteral(item, at, seen);
		}
	}

	seen.pop();
}

/** A BSON class's instance, which carries `_bsontype` from its prototype; a document holding that key itself is not one. */
export function isBsonValue(value: object): boolean {
	return '_bsontype' in value && !Object.hasOwn(value, '_bsontype');
}

/** A DBRef written as a document, `{ $ref, $id, $db? }`, which MongoDB reads as a value, not as operators. */
export function isDbRef(value: object): boolean {
	const [first, second] = Object.keys(value);

	return first === '$ref' && second === '$id';
}
