/** Keys no clause may name as a field: each reaches a prototype when written into an object in memory. */
export const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

const unsafe: ReadonlySet<string> = new Set(UNSAFE_KEYS);

export function isUnsafeKey(key: string): boolean {
	return unsafe.has(key);
}
