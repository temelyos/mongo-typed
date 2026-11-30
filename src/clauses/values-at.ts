import { matches, PathMatch } from './matcher.js';
import { childPath, FieldPath, valueKeySegment } from './path.js';
import { ownEntries } from './shared/objects.js';
import { valueKind } from './shared/values.js';
import { sparseList } from './shared/walk.js';

/** A value found below the path a clause stores or compares a whole value at. */
export interface ValueAt {
	path: FieldPath,
	value: unknown
}

/**
 * The values inside `value`, stored or compared whole at `at`, whose paths `match` matches, `value` itself included:
 * each key of an object and each element of a list, at any depth. A DBRef, a date, a regex and a BSON value are
 * values of their own; an element's path holds its index, which names no field, and a key no path can name (`$x`,
 * `a.b`, `__proto__`) a `valueKey` segment, which no clause's path holds. A sparse list is refused.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function valuesAt(value: unknown, at: FieldPath, match: PathMatch): ValueAt[] {
	const found: ValueAt[] = [];
	const visit = (item: unknown, path: FieldPath): void => {
		if (matches(match, path)) found.push({ path, value: item });

		switch (valueKind(item)) {
			case 'array':
			{
				const list = item as unknown[];

				for (let index = 0; index < list.length; index++) {
					if (!Object.hasOwn(list, index)) throw sparseList(path.raw, index);
					visit(list[index], childPath(path, { index, kind: 'index', text: String(index) }));
				}
				break;
			}
			case 'leaf':
				break;
			case 'object':
				for (const [key, entry] of ownEntries(item as object)) visit(entry, childPath(path, valueKeySegment(key)));
				break;
		}
	};

	visit(value, at);

	return found;
}
