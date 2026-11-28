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
export const MaxDepth = { arrayFilter: 197, document: 180, expression: 200, filter: 200, projection: 200, update: 198 } as const;

export type DepthGrammar = keyof typeof MaxDepth;

/**
 * Refuses `raw` where its objects and lists nest past `grammar`'s {@link MaxDepth}, or where one holds itself. The walk
 * stops at the limit, so its stack stays shallow, and remembers how deep each finished node goes, so a node shared
 * many times over is walked once.
 */
export function assertDepth(raw: unknown, at = '', grammar: DepthGrammar = 'filter'): void {
	const limit = MaxDepth[grammar];
	const isExpression = grammar === 'expression';
	const open = new Set<object>();
	const heights = new Map<object, number>();
	const refuse = () => new ClauseError('NestingDepth', at, `The clause nests more than ${limit} levels deep`);
	const visit = (value: unknown, depth: number): number => {
		if (!isContainer(value)) return 0;

		const known = heights.get(value);

		if (known !== undefined) {
			if (depth + known - 1 > limit) throw refuse();
			return known;
		}
		if (depth > limit) throw refuse();
		if (open.has(value)) throw new ClauseError('NotPlainData', at, 'The clause holds itself');

		open.add(value);

		let height = 1;

		for (const [key, item] of value instanceof Map ? value.entries() : Array.isArray(value) ? value.entries() : Object.entries(value)) {
			// An operator's argument is a list to mongod, written as one or not: a level of its own.
			if (isExpression && typeof key === 'string' && key.startsWith('$') && !Array.isArray(item)) {
				if (depth + 1 > limit) throw refuse();
				height = Math.max(height, 2 + visit(item, depth + 2));
			} else {
				height = Math.max(height, 1 + visit(item, depth + 1));
			}
		}
		open.delete(value);
		heights.set(value, height);

		return height;
	};

	// An expression computes a field: it starts a level down.
	visit(raw, isExpression ? 2 : 1);
}

function isContainer(value: unknown): value is Map<unknown, unknown> | object {
	return Array.isArray(value) || value instanceof Map || isPlainObject(value);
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

/**
 * `take`'s value for `site`, refused where it would read as something else: operators, or a key no field may have. In
 * an expression (`inExpression`), where it goes back in `$literal`, only a key no field may have.
 */
export function takeValue(take: ValueTake, site: Parameters<ValueTake>[0], inExpression = false): unknown {
	const value = take(site);

	if (!Object.is(value, site.value)) assertLiteral(value, site.path.raw, inExpression ? true : undefined);

	return value;
}
