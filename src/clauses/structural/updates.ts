/**
 * The structural transforms of an update of operators: each returns a new tree, sharing every node it leaves alone,
 * and the same tree when it changes nothing. A change mongod would refuse (a conflict, an array filter left unused or
 * missing) is refused as the parse refuses it.
 */
import type { ArrayFilterEntry, OperatorUpdateTree, UpdateClause, UpdateEntry, UpdateTree } from '../update/nodes.js';

import { ClauseError } from '../errors.js';
import { serializeFilter } from '../filter/serialize.js';
import { PathMatcher } from '../matcher.js';
import { FieldPath } from '../path.js';
import { kept } from '../shared/brand.js';
import { parseOperatorUpdate } from '../update/operators.js';
import { serializeUpdate } from '../update/serialize.js';

/** Which entries a transform acts on: those at a path a matcher matches, or those a test of each entry claims. */
export type EntryMatch = ((entry: UpdateEntry, clause: UpdateClause) => boolean) | PathMatcher;

function arrayFiltersOf(entries: readonly ArrayFilterEntry[]): unknown[] {
	return entries.map(entry => ('kind' in entry ? entry.value : serializeFilter(entry.filter)));
}

/** `update` checked as a parse checks one: it serialises, with its array filters, to an update that parses. */
export function checkedUpdate<TUpdate extends OperatorUpdateTree>(update: TUpdate): TUpdate {
	parseOperatorUpdate(serializeUpdate(update) as Record<string, unknown>, { arrayFilters: arrayFiltersOf(update.arrayFilters) });

	return update;
}

function isClaimed(match: EntryMatch, entry: UpdateEntry, clause: UpdateClause): boolean {
	return typeof match === 'function' ? match(entry, clause) : match.matches(entry.path);
}

/**
 * `update` with the entry `from.op` has at `from.path` moved to operator `to`, its value as given (`$set` to
 * `$setOnInsert`, say). Refused where `to` doesn't take that value, as the parse refuses it, or where `from` names
 * no entry.
 */
export function moveEntry<TUpdate extends UpdateTree>(update: TUpdate, from: { readonly op: UpdateClause['op'], readonly path: FieldPath | string }, to: UpdateClause['op']): TUpdate {
	const tree = operatorsOf(update, 'moveEntry');
	const raw = typeof from.path === 'string' ? from.path : from.path.raw;
	const clause = tree.clauses.find(each => each.op === from.op);
	const entry = clause?.entries.find(each => each.path.raw === raw);

	if (!clause || !entry) throw new ClauseError('InvalidClause', raw, `The update has no ${from.op} entry at '${raw}' to move`);
	if (to === from.op) return update;

	const written = serializeUpdate({ arrayFilters: [], clauses: [{ entries: [entry], op: from.op }], form: 'operators', kind: 'update' }) as Record<string, Record<string, unknown>>;
	const value = written[from.op]![raw];
	const without = tree.clauses.flatMap(each => (each !== clause ? [each] : each.entries.length === 1 ? [] : [{ entries: each.entries.filter(item => item !== entry), op: each.op }]));

	return kept(setEntry({ ...tree, clauses: without }, to, raw, value), update) as unknown as TUpdate;
}

function operatorsOf(update: UpdateTree, name: string): OperatorUpdateTree {
	if (update.form === 'pipeline') throw new ClauseError('InvalidClause', '', `${name} takes an update of operators; a pipeline's writes sit in its stages`);

	return update;
}

/**
 * `update` without the entries `match` claims: those at a path a matcher (`pathMatcher`) matches, or those a test of
 * `(entry, clause)` claims. A clause left empty is dropped, and an array filter no path names any longer.
 */
export function removeEntries<TUpdate extends UpdateTree>(update: TUpdate, match: EntryMatch): TUpdate {
	const tree = operatorsOf(update, 'removeEntries');
	const clauses = tree.clauses.flatMap((clause) => {
		const entries = clause.entries.filter(entry => !isClaimed(match, entry, clause));

		if (entries.length === clause.entries.length) return [clause];

		return entries.length === 0 ? [] : [{ entries, op: clause.op }];
	});

	const isChanged = clauses.length !== tree.clauses.length || clauses.some((clause, index) => clause !== tree.clauses[index]);

	return isChanged ? kept(withClauses(tree, clauses), update) as TUpdate : update;
}

/**
 * `update` with `op`'s entry at `path` set to `value`, as `{ [op]: { [path]: value } }` reads: replacing the entry
 * `op` has there, or added after `op`'s others (a clause of `op` added last when it has none). Refused where mongod
 * would refuse the result: a conflict with another path, an array filter `path` names that `update` lacks.
 */
export function setEntry<TUpdate extends UpdateTree>(update: TUpdate, op: UpdateClause['op'], path: FieldPath | string, value: unknown): TUpdate {
	const tree = operatorsOf(update, 'setEntry');
	const raw = typeof path === 'string' ? path : path.raw;
	const identifiers = [...raw.matchAll(/\$\[([^\]]+)\]/g)].map(([, identifier]) => identifier);
	const filters = tree.arrayFilters.filter(entry => !('kind' in entry) && identifiers.includes(entry.identifier));
	const [entry] = parseOperatorUpdate({ [op]: { [raw]: value } }, { arrayFilters: arrayFiltersOf(filters) }).clauses[0]!.entries;
	const at = tree.clauses.findIndex(clause => clause.op === op);
	let clauses: UpdateClause[];

	if (at < 0) {
		clauses = [...tree.clauses, { entries: [entry!], op }];
	} else {
		const { entries } = tree.clauses[at]!;
		const same = entries.findIndex(each => each.path.raw === raw);
		const next = same < 0 ? [...entries, entry!] : entries.map((each, index) => (index === same ? entry! : each));

		clauses = tree.clauses.map((clause, index) => (index === at ? { entries: next, op } : clause));
	}

	return kept(withClauses(tree, clauses), update) as TUpdate;
}

/** The identifiers `$[identifier]` segments name across `clauses`, `$rename` targets included. */
function usedIdentifiers(clauses: readonly UpdateClause[]): Set<string> {
	const used = new Set<string>();

	for (const { entries } of clauses) {
		for (const entry of entries) {
			for (const path of entry.op === '$rename' ? [entry.path, entry.to] : [entry.path]) {
				for (const segment of path.segments) if (segment.kind === 'filtered') used.add(segment.identifier);
			}
		}
	}

	return used;
}

/**
 * `update` with `clauses`, its array filters kept where a path still names their identifier and dropped where none
 * does (mongod refuses an unused one); checked.
 */
function withClauses<TUpdate extends OperatorUpdateTree>(update: TUpdate, clauses: readonly UpdateClause[]): TUpdate {
	const used = usedIdentifiers(clauses);
	const arrayFilters = update.arrayFilters.filter(entry => 'kind' in entry || used.has(entry.identifier));

	return checkedUpdate({ ...update, arrayFilters: arrayFilters.length === update.arrayFilters.length ? update.arrayFilters : arrayFilters, clauses });
}

/**
 * `update` without the clauses of operator `op`, or those `op` claims: an update's clauses of operators, a
 * pipeline's stages. An array filter no path names any longer is dropped.
 */
export function withoutUpdateOperator<TUpdate extends UpdateTree>(update: TUpdate, op: ((op: string) => boolean) | string): TUpdate {
	const isDropped = typeof op === 'string' ? (name: string) => name === op : op;

	if (update.form === 'pipeline') {
		const stages = update.stages.filter(stage => !isDropped(stage.op));

		return stages.length === update.stages.length ? update : kept({ ...update, stages }, update);
	}

	const clauses = update.clauses.filter(clause => !isDropped(clause.op));

	return clauses.length === update.clauses.length ? update : kept(withClauses(update, clauses), update) as TUpdate;
}
