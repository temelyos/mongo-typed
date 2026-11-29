/** An object literal: its prototype is `Object.prototype` or `null`. Class instances (`Date`, BSON values, `Map`) are not. */
export type Plain = Record<string, unknown>;

/** How MongoDB prints `value` in an error message. */
export function bsonText(value: unknown): string {
	if (Array.isArray(value)) return value.length > 0 ? `[ ${value.map(bsonText).join(', ')} ]` : '[]';
	if (value instanceof Date) return `new Date(${value.getTime()})`;
	if (isPlainObject(value)) {
		const entries = ownEntries(value);

		return entries.length > 0 ? `{ ${entries.map(([key, entry]) => `${key}: ${bsonText(entry)}`).join(', ')} }` : '{}';
	}

	return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/** The name MongoDB gives `value`'s BSON type, as the Node driver stores it. */
export function bsonType(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'array';
	if (value instanceof Date) return 'date';
	if (value instanceof RegExp) return 'regex';
	if (typeof value === 'boolean') return 'bool';
	if (typeof value === 'bigint') return 'long';
	if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) <= 2 ** 31 - 1 ? 'int' : 'double';

	return typeof value === 'string' ? 'string' : 'object';
}

/** `target[key] = value`, a `__proto__` key kept as a field rather than setting the prototype. */
export function defineField(target: Plain, key: string, value: unknown): void {
	if (key === '__proto__') {
		Object.defineProperty(target, key, { configurable: true, enumerable: true, value, writable: true });
	} else {
		target[key] = value;
	}
}

export function isPathUnder(parent: string, path: string): boolean {
	return parent === '' ? path !== '' : path.startsWith(`${parent}.`);
}

/** Deeper than any clause may nest (`MAX_DEPTH`), so a walk stopping past it misses nothing a parse would take. */
const PLAIN_DATA_DEPTH = 256;

/**
 * Whether `value` is plain data, as a request carries it: scalars, `Date`s and `RegExp`s, and lists and objects of
 * plain or no prototype of them, none reached twice, no function, and no key of `refusedKeys`.
 */
export function isPlainData(value: unknown, refusedKeys: ReadonlySet<string> = new Set(), seen = new Set<object>(), depth = 0): boolean {
	if (typeof value === 'function') return false;
	if (value === null || typeof value !== 'object' || value instanceof Date || value instanceof RegExp) return true;
	// Past any depth a clause may reach, the depth check refuses it; the walk stops here so its stack stays shallow.
	if (depth > PLAIN_DATA_DEPTH) return true;
	if (seen.has(value)) return false;
	seen.add(value);

	const keys = Object.keys(value);

	if (Array.isArray(value) ? keys.length !== value.length : !isPlainPrototype(Object.getPrototypeOf(value))) return false;

	return keys.every(key => !refusedKeys.has(key) && isPlainData((value as Record<string, unknown>)[key], refusedKeys, seen, depth + 1));
}

export function isPlainObject(value: unknown): value is Plain {
	if (value === null || typeof value !== 'object') return false;
	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

/** Whether `prototype` is a plain object's: `Object.prototype`, or none. */
export function isPlainPrototype(prototype: unknown): boolean {
	return prototype === Object.prototype || prototype === null;
}

export function joinPath(prefix: string, key: string): string {
	return prefix ? `${prefix}.${key}` : key;
}

/** `value` as the refusal of an option names it: by its kind alone, any object as one. */
export function kindOf(value: unknown): string {
	if (value === null || value === undefined) return String(value);
	if (Array.isArray(value)) return 'an array';

	return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** Own enumerable string keys and values, in order; a `__proto__` own key is data. */
export function ownEntries(value: object): [string, unknown][] {
	return Object.keys(value).map(key => [key, (value as Plain)[key]]);
}

/** Whether one path is the other or lies below it. */
export function pathsOverlap(a: string, b: string): boolean {
	return a === b || isPathUnder(a, b) || isPathUnder(b, a);
}
