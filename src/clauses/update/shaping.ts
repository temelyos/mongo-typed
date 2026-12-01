/**
 * How a parse reads an update's entries before it reads each as a clause: `flatten` reads an object `$set` or
 * `$setOnInsert` writes as the fields it holds. `ignoreUndefined` is read as the statement is copied
 * ({@link UpdateUndefinedKeys}).
 */
import { ClauseError } from '../errors.js';
import { FieldPath, parsePath, SegmentResolver, valueKeySegment } from '../path.js';
import { kindOf, ownEntries } from '../shared/objects.js';
import { Digits } from '../shared/segments.js';
import { valueKind } from '../shared/values.js';
import { UndefinedKeys } from '../shared/walk.js';

/**
 * Which objects `$set` and `$setOnInsert` write a parse reads as the fields they hold (`UpdateParseOptions.flatten`):
 * asked of each entry, and each object below one it took, whose value is a plain object; `path` is read as the
 * entry's path is, by the schema where there is one.
 */
export type FlattenTest = (path: FieldPath, op: '$set' | '$setOnInsert') => boolean;

export interface ShapingOptions {
	flatten?: FlattenTest,
	resolve?: SegmentResolver
}

/** An update's keys holding `undefined` its copy leaves out with `ignoreUndefined`: all but those in a condition, `$pull`'s or `$pullAll`'s. */
export const UpdateUndefinedKeys: UndefinedKeys = { conditions: new Set(['$pull', '$pullAll']), from: 'update' };

/** An entry as a parse reads it: its key, its value, and its path where reading it already read the path. */
export type ShapedEntry = readonly [key: string, value: unknown, path?: FieldPath];

/** The fields an object `op` writes at `key` is read as, where `test` takes it; otherwise the entry itself. */
function flattened(op: '$set' | '$setOnInsert', key: string, value: unknown, test: FlattenTest, resolve: SegmentResolver | undefined): ShapedEntry[] {
	if (valueKind(value) !== 'object') return [[key, value]];

	const path = parsePath(key, 'update', { resolve });
	// The test is handed a copy: whatever it does with it, the entry's own path is the one read here.
	const isTaken = test({ ...path, segments: path.segments.map(segment => ({ ...segment })) }, op);

	if (typeof isTaken !== 'boolean') throw new TypeError(`parseUpdate: expected flatten to return a boolean, got ${kindOf(isTaken)}`);
	if (!isTaken) return [[key, value, path]];

	return ownEntries(value as object).flatMap(([field, item]) => {
		const refused = () => new ClauseError('TransformRefused', key, `flatten reads the object at '${key}' as its fields, and no path can name its key '${field}'`);

		if (valueKeySegment(field).kind === 'valueKey') throw refused();

		const below = `${key}.${field}`;

		// Digits a path would read as a list's position, where the object set whole keys a field: unless a schema reads a
		// record's key or a field it declares there.
		if (Digits.test(field) && !['field', 'key'].includes(parsePath(below, 'update', { resolve }).segments.at(-1)!.kind)) throw refused();

		return flattened(op, below, item, test, resolve);
	});
}

/**
 * The entries `key: value` of `op`'s clause is read as, in its place: where `flatten` takes it, the fields of the object
 * it writes, each at its path, in the object's order; otherwise the entry itself.
 */
export function shapedEntries(op: string, key: string, value: unknown, options: ShapingOptions): readonly ShapedEntry[] {
	if (options.flatten && (op === '$set' || op === '$setOnInsert')) return flattened(op, key, value, options.flatten, options.resolve);

	return [[key, value]];
}
