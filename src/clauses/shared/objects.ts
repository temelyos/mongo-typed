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

export function isPlainObject(value: unknown): value is Plain {
	if (value === null || typeof value !== 'object') return false;
	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

export function joinPath(prefix: string, key: string): string {
	return prefix ? `${prefix}.${key}` : key;
}

/** Own enumerable string keys and values, in order; a `__proto__` own key is data. */
export function ownEntries(value: object): [string, unknown][] {
	return Object.keys(value).map(key => [key, (value as Plain)[key]]);
}

/** Whether one path is the other or lies below it. */
export function pathsOverlap(a: string, b: string): boolean {
	return a === b || isPathUnder(a, b) || isPathUnder(b, a);
}
