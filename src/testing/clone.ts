/**
 * A deep copy of plain objects and arrays, each object keeping its prototype (`null` included) and key order; anything
 * else shared. A list is copied by the indexes it owns, its holes and length kept.
 */
export function cloneClause<T>(value: T): T {
	if (Array.isArray(value)) {
		const copy: unknown[] = [];

		copy.length = value.length;
		for (const key of Object.keys(value)) (copy as unknown as Record<string, unknown>)[key] = cloneClause((value as unknown as Record<string, unknown>)[key]);

		return copy as T;
	}
	if (value === null || typeof value !== 'object') return value;

	const prototype: unknown = Object.getPrototypeOf(value);

	if (prototype !== Object.prototype && prototype !== null) return value;

	const copy = Object.create(prototype as null | object) as Record<string, unknown>;

	for (const key of Object.keys(value)) {
		Object.defineProperty(copy, key, { configurable: true, enumerable: true, value: cloneClause((value as Record<string, unknown>)[key]), writable: true });
	}

	return copy as T;
}

function isPlain(value: object): boolean {
	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

/** Whether `a` and `b` are the same clause, compared deeply with every object's keys in order, and its prototype unless `prototypes` is false. */
export function isSameClause(a: unknown, b: unknown, options: { prototypes?: boolean } = {}): boolean {
	if (Object.is(a, b)) return true;
	if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
	if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;

		// By the indexes each owns, so a sparse list costs what it holds, not its length.
		const keys = Object.keys(a);
		const others = Object.keys(b);

		return keys.length === others.length && keys.every((key, index) => key === others[index] && isSameClause((a as unknown as Record<string, unknown>)[key], (b as unknown as Record<string, unknown>)[key], options));
	}
	if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
	if (a instanceof Map && b instanceof Map) return isSameClause([...a.entries()], [...b.entries()], options);
	if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b) && (options.prototypes !== false || !isPlain(a) || !isPlain(b))) return false;

	const keys = Object.keys(a);
	const others = Object.keys(b);

	return keys.length === others.length && keys.every((key, index) => key === others[index] && isSameClause((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], options));
}
