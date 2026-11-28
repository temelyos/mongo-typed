import { matches, PathMatch } from './matcher.js';
import { childPath, FieldPath } from './path.js';
import { ownEntries } from './shared/objects.js';
import { Digits } from './shared/segments.js';
import { valueKind } from './shared/values.js';

/** A value found below the path a clause stores or compares a whole value at. */
export interface ValueAt {
	path: FieldPath,
	value: unknown
}

/**
 * The values inside `value`, stored or compared whole at `at`, whose paths `match` matches, `value` itself included:
 * each key of an object and each element of a list, at any depth. A DBRef, a date, a regex and a BSON value are
 * values of their own; an element's path holds its index, which names no field.
 */
export function valuesAt(value: unknown, at: FieldPath, match: PathMatch): ValueAt[] {
	const found: ValueAt[] = [];
	const visit = (item: unknown, path: FieldPath): void => {
		if (matches(match, path)) found.push({ path, value: item });

		switch (valueKind(item)) {
			case 'array':
				for (const [index, element] of (item as unknown[]).entries()) visit(element, childPath(path, { index, kind: 'index', text: String(index) }));
				break;
			case 'leaf':
				break;
			case 'object':
				for (const [key, entry] of ownEntries(item as object)) visit(entry, childPath(path, Digits.test(key) ? { kind: 'key', text: key } : { kind: 'field', text: key }));
				break;
		}
	};

	visit(value, at);

	return found;
}
