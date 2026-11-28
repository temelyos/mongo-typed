import type { FieldPath } from '../path.js';
import type { ValueTake } from '../sites.js';

import { ClauseError } from '../errors.js';
import { isPlainObject } from './objects.js';
import { assertLiteral } from './values.js';

/**
 * How many levels a clause of each grammar may nest, each object and list one level, as mongod 8.0.17 takes it (its
 * probes): it refuses a command nesting past 201 levels, which leaves a find's filter or projection 200, an update
 * document 198 (a `$set` value 196), an array filter 197; an inserted document, or the row an upsert seeds, 180. An
 * expression counts each operator twice, as mongod writes its arguments back as a list, below the field it computes.
 */
export const MAX_DEPTH = { arrayFilter: 197, document: 180, expression: 200, filter: 200, projection: 200, update: 198 } as const;

export type DepthGrammar = keyof typeof MAX_DEPTH;

/** The objects and lists a depth check walked: a clause's own values, which a parse never writes to. */
export interface Walked {
	has(value: object): boolean
}

/**
 * Refuses `list` at its first hole, an index it doesn't own: BSON holds no sparse list, so no clause is one, and a
 * list's `length` may promise far more elements than it holds. A dense list costs one pass; the walks over clauses
 * check as they go, with {@link sparseList}.
 */
export function assertDense(list: readonly unknown[], at: string): void {
	for (let index = 0; index < list.length; index++) {
		if (!Object.hasOwn(list, index)) throw sparseList(at, index);
	}
}

/**
 * Refuses `raw`, sitting `outerDepth` levels down, where its objects and lists nest past `grammar`'s {@link MAX_DEPTH}, or where one holds itself. The walk
 * stops at the limit, so its stack stays shallow, and remembers how deep each finished node goes, so a node shared
 * many times over is walked once.
 */
export function assertDepth(raw: unknown, at = '', grammar: DepthGrammar = 'filter', outerDepth = grammar === 'expression' ? 1 : 0): Walked {
	const limit = MAX_DEPTH[grammar];
	const isExpression = grammar === 'expression';
	const open = new Set<object>();
	const heights = new Map<object, number>();
	const empties = new Set<object>();
	const refuse = () => new ClauseError('NestingDepth', at, `The clause nests more than ${limit} levels deep`);
	const visit = (value: unknown, depth: number): number => {
		if (!isContainer(value)) return 0;
		// A stored document's limit counts the levels its values sit at: an empty object or list holds none.
		if (grammar === 'document' && isEmpty(value)) {
			empties.add(value);
			return 0;
		}

		const known = heights.get(value);

		if (known !== undefined) {
			if (depth + known - 1 > limit) throw refuse();
			return known;
		}
		if (depth > limit) throw refuse();
		if (open.has(value)) throw new ClauseError('NotPlainData', at, 'The clause holds itself');

		open.add(value);

		let height = 1;

		if (Array.isArray(value)) {
			for (let index = 0; index < value.length; index++) {
				if (!Object.hasOwn(value, index)) throw sparseList(at, index);
				height = Math.max(height, 1 + visit(value[index], depth + 1));
			}
		} else {
			for (const [key, item] of value instanceof Map ? value.entries() : Object.entries(value)) {
				// An operator's argument is a list to mongod, written as one or not: a level of its own.
				if (isExpression && typeof key === 'string' && key.startsWith('$') && !Array.isArray(item)) {
					if (depth + 1 > limit) throw refuse();
					height = Math.max(height, 2 + visit(item, depth + 2));
				} else {
					height = Math.max(height, 1 + visit(item, depth + 1));
				}
			}
		}
		open.delete(value);
		heights.set(value, height);

		return height;
	};

	// An expression computes a field: it starts a level down, or as many as sit above it.
	visit(raw, 1 + outerDepth);

	return { has: value => heights.has(value) || empties.has(value) };
}

/**
 * Refuses `value` stored at `path` of a row where the row would nest past a document's depth, as mongod refuses the
 * row an upsert inserts: the row and the objects of the path's segments, then the value's own levels.
 */
export function assertRowDepth(path: FieldPath, value: unknown): void {
	assertRowLevels(path, valueDepth(value));
}

/** {@link assertRowDepth} for a value of `levels` levels, measured by its caller. */
export function assertRowLevels(path: FieldPath, levels: number): void {
	if (path.segments.length + levels > MAX_DEPTH.document) throw new ClauseError('NestingDepth', path.raw, `Document exceeds maximum nesting depth of ${MAX_DEPTH.document}`);
}

function isContainer(value: unknown): value is Map<unknown, unknown> | object {
	return Array.isArray(value) || value instanceof Map || isPlainObject(value);
}

function isEmpty(value: object): boolean {
	return value instanceof Map ? value.size === 0 : Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0;
}

/** `list` with each item mapped; the same list when none changes. */
export function mapList<T>(list: readonly T[], map: (item: T, index: number) => T): readonly T[] {
	let result: T[] | undefined;

	for (const [index, item] of list.entries()) {
		const mapped = map(item, index);

		if (!Object.is(mapped, item)) (result ??= list.slice())[index] = mapped;
	}

	return result ?? list;
}

/** The refusal of a list at `at` with a hole at `index`. */
export function sparseList(at: string, index: number): ClauseError {
	return new ClauseError('SparseArray', at, `The list at '${at}' has a hole at ${index}: BSON holds no sparse list`);
}

/**
 * `take`'s value for `site`, refused where it would read as something else: operators, or a key no field may have. In
 * an expression (`inExpression`), where it goes back in `$literal`, only a key no field may have.
 */
export function takeValue(take: ValueTake, site: Parameters<ValueTake>[0], inExpression = false): unknown {
	const value = take(site);

	if (!Object.is(value, site.value)) assertLiteral(value, site.path.raw, inExpression ? true : undefined);

	return value;
}

/**
 * How many objects and lists deep `value` nests, as a stored document's limit counts them: 0 for a value that is
 * neither, and for an empty object or list, which holds no value a level down. A node met again is measured once.
 */
export function valueDepth(value: unknown, known = new Map<object, number>()): number {
	if ((!Array.isArray(value) && !isPlainObject(value)) || isEmpty(value)) return 0;

	const measured = known.get(value);

	if (measured !== undefined) return measured;

	let depth = 0;

	for (const item of Array.isArray(value) ? value : Object.values(value)) depth = Math.max(depth, valueDepth(item, known));
	known.set(value, depth + 1);

	return depth + 1;
}
