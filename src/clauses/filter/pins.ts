import type { ConditionNode, FilterOperatorNode, FilterTree } from './nodes.js';

import { ClauseError } from '../errors.js';
import { FieldPath } from '../path.js';
import { BsonEquals, isSameSent, isSameValue } from '../same-value.js';
import { assertTree } from '../shared/brand.js';
import { defineField, isPlainObject } from '../shared/objects.js';
import { assertRowValue, isRegex } from '../shared/values.js';
import { assertRowDepth, emptyLike, mapList } from '../shared/walk.js';
import { walkClauses } from './queries.js';

/**
 * What a filter pins:
 * - `mongoSeed`: what mongod seeds an upsert's inserted row with, refusing a path pinned twice or beside one below
 *   it, `$expr` anywhere in the filter, and a `$`-prefixed key in the row's `_id`, as mongod does;
 * - `everyRow`: what every row it matches holds: a scalar equality, or `$eq`'s scalar beside other operators, at the
 *   top level or in `$and` arms; a path pinned to two values pins nothing;
 * - `topLevel`: a scalar equality, alone or by `$eq` alone, at the top level only.
 */
export type EqualityMode = 'everyRow' | 'mongoSeed' | 'topLevel';

/** A path and the value a filter pins it to. */
export interface EqualityPin {
	path: FieldPath,
	value: unknown
}

/** A node of a trie of dotted paths, holding the least index of a path that ends at it and of one that ends below it. */
interface PathNode {
	children: Map<string, PathNode>,
	end?: number,
	endBelow?: number
}

/** `values` without repeats, as mongod reads them sent: `undefined` the driver's `null`. */
function distinctSent(values: readonly unknown[], equals?: BsonEquals): unknown[] {
	return values.filter((value, index) => values.findIndex(other => isSameSent(other, value, equals)) === index);
}

/** The values `condition` pins its path to, as mongod seeds an upsert: `$eq` first, then a `$in` of one distinct value, then `$all`'s. */
function equalities(condition: ConditionNode, equals?: BsonEquals): unknown[] {
	if (condition.kind === 'equals') return isRegex(condition.value) ? [] : [condition.value];

	const pinned: unknown[] = [];
	const eq = findOp(condition.ops, '$eq');
	const inList = findOp(condition.ops, '$in');
	const all = findOp(condition.ops, '$all');

	if (eq) pinned.push(eq.value);

	if (inList) {
		const distinct = distinctSent(inList.values, equals);

		if (distinct.length === 1 && !isRegex(distinct[0])) pinned.push(distinct[0]);
	}

	if (all) pinned.push(...all.items.flatMap(item => (item.kind === 'value' && !isRegex(item.value) ? [item.value] : [])));

	return pinned;
}

/**
 * The values `filter` pins its paths to, by `mode` ({@link EqualityMode}). For `mongoSeed`, values are read as the
 * driver sends them ({@link isSameSent}), so `$in: [undefined, null]` seeds `null`, and each `undefined` in a list, a
 * `Map` or a plain object is reported as `null`; numbers compare by value whatever their BSON width, as mongod compares
 * them; and `equals` compares two strings as the collection's collation.
 *
 * What it finds is the tree's own, by identity, read-only: editing it is unsupported. A `mongoSeed` value holding such
 * an `undefined` is the exception, a copy with `null` in its place. A tree changes through its
 * transforms: a node or value one takes back (a clause for `replaceClauses`, a value `mapValues`' map returns) may be
 * an edited copy (`cloneClause` from `mongo-typed/testing` copies one); a copy of a root is no tree.
 */
export function equalityPins(filter: FilterTree, mode: EqualityMode, options: { equals?: BsonEquals } = {}): EqualityPin[] {
	assertTree('equalityPins', filter, 'filter');

	switch (mode) {
		case 'everyRow': return everyRowPins(filter, new Map(), new Set());
		case 'mongoSeed': return mongoSeeds(filter, options.equals);
		case 'topLevel': return filter.clauses.flatMap((clause): EqualityPin[] => {
			const value = clause.kind === 'field' ? scalarEquality(clause.condition) : undefined;

			return clause.kind === 'field' && value !== undefined ? [{ path: clause.path, value: value.value }] : [];
		});
		default: throw new TypeError(`equalityPins: expected a mode of 'everyRow', 'mongoSeed' or 'topLevel', got '${String(mode)}'`);
	}
}

/** The values `condition` is an equality to, any one of them, when it is nothing more; `undefined` for anything else. */
function equalValues(condition: ConditionNode): undefined | unknown[] {
	if (condition.kind === 'equals') return isRegex(condition.value) ? undefined : [condition.value];
	if (condition.ops.length !== 1) return undefined;

	const node = condition.ops[0]!;

	if (node.op === '$eq') return isRegex(node.value) ? undefined : [node.value];
	if (node.op === '$in') return node.values.some(value => isRegex(value) || (isPlainObject(value) && '$elemMatch' in value)) ? undefined : [...node.values];
	if (node.op === '$all' && node.items.length === 1) return node.items[0]!.kind === 'value' && !isRegex(node.items[0]!.value) ? [node.items[0]!.value] : undefined;

	return undefined;
}

function everyRowPins(filter: FilterTree, pinned: Map<string, EqualityPin>, conflicting: Set<string>): EqualityPin[] {
	for (const clause of filter.clauses) {
		if (clause.kind === 'logical' && clause.op === '$and') {
			for (const arm of clause.arms) everyRowPins(arm, pinned, conflicting);
			continue;
		}

		if (clause.kind !== 'field' || conflicting.has(clause.path.raw)) continue;

		const operand = clause.condition.kind === 'equals' ? clause.condition.value : findOp(clause.condition.ops, '$eq')?.value;

		if (operand === undefined || !isScalar(operand)) continue;

		const earlier = pinned.get(clause.path.raw);

		if (earlier && !isSameValue(earlier.value, operand)) {
			pinned.delete(clause.path.raw);
			conflicting.add(clause.path.raw);
		} else {
			pinned.set(clause.path.raw, { path: earlier?.path ?? clause.path, value: operand });
		}
	}

	return [...pinned.values()];
}

function findOp<TOp extends FilterOperatorNode['op']>(ops: readonly FilterOperatorNode[], op: TOp): (FilterOperatorNode & { op: TOp }) | undefined {
	return ops.find((node): node is FilterOperatorNode & { op: TOp } => node.op === op);
}

/**
 * The first pair of `paths` mongod refuses to seed from, as a loop over each path and the ones after it finds it:
 * the least index with a conflict, and the least later index it conflicts with. One walk, from the last path back,
 * over a trie that knows the least index ending at and below each node.
 */
function firstConflict(paths: readonly string[]): undefined | { at: number, other: number } {
	const root: PathNode = { children: new Map() };
	let first: undefined | { at: number, other: number };

	for (let at = paths.length - 1; at >= 0; at--) {
		const segments = paths[at]!.split('.');
		let node = root;
		let other: number | undefined;
		const visited: PathNode[] = [];

		for (const segment of segments) {
			if (node.end !== undefined && node !== root) other = Math.min(other ?? Infinity, node.end);

			let child = node.children.get(segment);

			if (!child) node.children.set(segment, child = { children: new Map() });
			visited.push(node);
			node = child;
		}

		if (node.endBelow !== undefined) other = Math.min(other ?? Infinity, node.endBelow);
		if (other !== undefined) first = { at, other };

		node.end = at;
		node.endBelow = at;
		for (const above of visited) above.endBelow = at;
	}

	return first;
}

function isScalar(value: unknown): boolean {
	return value === null || typeof value !== 'object' || value instanceof Date;
}

function mongoSeeds(filter: FilterTree, equals?: BsonEquals): EqualityPin[] {
	walkClauses(filter, 'all', { logical: [] }, undefined, (clause) => {
		if (clause.kind === 'expr') throw new ClauseError('InvalidClause', '$expr', '$expr is not allowed in the query predicate for an upsert');
	});

	const seeds: EqualityPin[] = [];
	const collect = (tree: FilterTree): void => {
		for (const clause of tree.clauses) {
			if (clause.kind === 'logical' && clause.op === '$and') {
				for (const arm of clause.arms) collect(arm);
			} else if (clause.kind === 'logical' && clause.op === '$or' && clause.arms.length === 1) {
				collect(clause.arms[0]!);
			} else if (clause.kind === 'logical' && clause.op === '$or') {
				const pinned = orEquality(clause.arms, equals);

				if (pinned) seeds.push(pinned);
			} else if (clause.kind === 'field') {
				for (const value of equalities(clause.condition, equals)) seeds.push({ path: clause.path, value });
			}
		}
	};

	collect(filter);

	const conflict = firstConflict(seeds.map(({ path }) => path.raw));

	if (conflict) {
		const path = seeds[conflict.at]!.path.raw;
		const other = seeds[conflict.other]!.path.raw;

		if (path === other) throw new ClauseError('MatchedTwice', path, `cannot infer query fields to set, path '${path}' is matched twice`);

		const [below, above] = path.length > other.length ? [path, other] : [other, path];

		throw new ClauseError('MatchedTwice', below, `cannot infer query fields to set, both paths '${below}' and '${above}' are matched`);
	}

	for (const { path, value } of seeds) {
		// The row holds the path's objects, then the value's; its `_id` no `$` key.
		assertRowDepth(path, value);
		assertRowValue(path, value);
	}

	const copies = new Map<object, unknown>();

	return seeds.map(({ path, value }) => ({ path, value: sentValue(value, copies) }));
}

/**
 * The one path and value an `$or` of several arms pins, as mongod reads it: every arm, once nested `$or`s and
 * single-arm `$and`s are unwrapped, an equality on the same one path, all of them to one value.
 */
function orEquality(arms: readonly FilterTree[], equals?: BsonEquals): EqualityPin | undefined {
	const unwrap = (arm: FilterTree): FilterTree[] => {
		const [only, ...others] = arm.clauses;

		if (!only || others.length > 0 || only.kind !== 'logical') return [arm];
		if (only.op === '$or') return only.arms.flatMap(unwrap);
		if (only.op === '$and' && only.arms.length === 1) return unwrap(only.arms[0]!);

		return [arm];
	};
	const values: unknown[] = [];
	let path: FieldPath | undefined;

	for (const arm of arms.flatMap(unwrap)) {
		const [clause, ...others] = arm.clauses;

		if (!clause || others.length > 0 || clause.kind !== 'field') return undefined;

		const equal = (path?.raw ?? clause.path.raw) === clause.path.raw ? equalValues(clause.condition) : undefined;

		if (!equal) return undefined;

		path ??= clause.path;
		values.push(...equal);
	}

	const distinct = distinctSent(values, equals);

	return path !== undefined && distinct.length === 1 ? { path, value: distinct[0] } : undefined;
}

/** The `_id` every row `filter` matches holds, when it pins one string. */
export function pinnedId(filter: FilterTree): string | undefined {
	assertTree('pinnedId', filter, 'filter');

	const pin = equalityPins(filter, 'everyRow').find(({ path }) => path.raw === '_id');

	return typeof pin?.value === 'string' ? pin.value : undefined;
}

/** The scalar `condition` pins its path to by itself: the value, or `$eq` alone. */
function scalarEquality(condition: ConditionNode): undefined | { value: unknown } {
	if (condition.kind === 'equals') return condition.value !== undefined && isScalar(condition.value) ? { value: condition.value } : undefined;

	const [only, ...others] = condition.ops;

	return only?.op === '$eq' && others.length === 0 && only.value !== undefined && isScalar(only.value) ? { value: only.value } : undefined;
}

/**
 * `value` as the driver sends it: each `undefined` in a list, a `Map` or a plain object a `null`, copied only where one
 * is. A BSON value is kept as it is: a DBRef's field holding `undefined` is sent as no field, a Code's scope's as `null`.
 */
function sentValue(value: unknown, copies: Map<object, unknown>): unknown {
	if (value === undefined) return null;
	if (!Array.isArray(value) && !(value instanceof Map) && !isPlainObject(value)) return value;
	if (copies.has(value)) return copies.get(value);

	let sent: unknown = value;

	if (Array.isArray(value)) {
		sent = mapList(value, item => sentValue(item, copies));
	} else {
		const entries = [...(value instanceof Map ? value : Object.entries(value))].map(([key, item]) => [key, item, sentValue(item, copies)] as const);

		if (entries.some(([, item, each]) => !Object.is(item, each))) {
			if (value instanceof Map) {
				sent = new Map(entries.map(([key, , each]) => [key, each]));
			} else {
				const object = emptyLike(value);

				for (const [key, , each] of entries) defineField(object, key as string, each);
				sent = object;
			}
		}
	}

	copies.set(value, sent);

	return sent;
}
