import type { ValueTake } from '../sites.js';

import { ClauseError } from '../errors.js';
import { isPlainObject } from './objects.js';
import { assertLiteral } from './values.js';

/** How many objects and lists deep a clause may nest: the limit MongoDB documents for BSON documents. */
export const MAX_DEPTH = 100;

/** Refuses `raw` where its objects and lists nest more than {@link MAX_DEPTH} deep, or where one holds itself. */
export function assertDepth(raw: unknown, at = ''): void {
	const open = new Set<object>();
	// Recursion stops at MAX_DEPTH, so the stack stays shallow; `open` holds the objects on the way down, not every one seen.
	const visit = (value: unknown, depth: number): void => {
		if (!isContainer(value)) return;
		if (depth > MAX_DEPTH) throw new ClauseError('NestingDepth', at, `The clause nests more than ${MAX_DEPTH} levels deep`);
		if (open.has(value)) throw new ClauseError('NotPlainData', at, 'The clause holds itself');

		open.add(value);
		for (const item of value instanceof Map ? value.values() : Array.isArray(value) ? value : Object.values(value)) visit(item, depth + 1);
		open.delete(value);
	};

	visit(raw, 1);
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
