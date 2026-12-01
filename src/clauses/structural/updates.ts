/**
 * The structural transforms of an update of operators: each returns a new tree, sharing every node it leaves alone,
 * and the same tree when it changes nothing. An entry a transform adds is parsed alone, read as the tree was (its
 * schema, its variables, whether it upserts); what the change can break besides (a conflict with another path, the
 * array filters' use) is checked; nothing it leaves alone is read again.
 */
import type { OperatorUpdateTree, UpdateClause, UpdateEntry, UpdateTree } from '../update/nodes.js';

import { ClauseError } from '../errors.js';
import { serializeFilter } from '../filter/serialize.js';
import { assertTransformMatch, PathMatcher } from '../matcher.js';
import { FieldPath } from '../path.js';
import { isSameWrite } from '../same-value.js';
import { asCaller, assertTree, kept } from '../shared/brand.js';
import { optionsOf } from '../shared/raw.js';
import { assertDepth, copyChecked } from '../shared/walk.js';
import { assertArrayFilterUse, assertNoConflicts, parseOperatorUpdate } from '../update/operators.js';
import { serializeUpdate } from '../update/serialize.js';
import { UpdateUndefinedKeys } from '../update/shaping.js';
import { assertUpsertDepth } from '../update/upsert.js';

/**
 * Which entries a transform acts on: those a matcher (`pathMatcher`, by `exact` or `within`) matches, at either end of a
 * `$rename`, or those a test of `(entry, clause)` claims.
 */
export type EntryTest = ((entry: UpdateEntry, clause: UpdateClause) => boolean) | PathMatcher;

/** An entry {@link setEntry} writes: `{ [op]: { [path]: value } }`. */
export interface NewEntry {
	readonly op: UpdateClause['op'],
	readonly path: FieldPath | string,
	readonly value: unknown
}

function isClaimed(test: EntryTest, entry: UpdateEntry, clause: UpdateClause): boolean {
	if (typeof test === 'function') return test(entry, clause);

	return test.matches(entry.path) || (entry.op === '$rename' && test.matches(entry.to));
}

function isSameEntry(a: UpdateEntry, b: UpdateEntry): boolean {
	const write = (entry: UpdateEntry) => serializeUpdate({ arrayFilters: [], clauses: [{ entries: [entry], op: entry.op }], form: 'operators', kind: 'update' });

	return a.op === b.op && isSameWrite(write(a), write(b));
}

/**
 * `update` with the entry `from.op` has at `from.path` moved to operator `to`, its value as given (`$set` to
 * `$setOnInsert`, say). Refused (`TransformRefused`) where `from` names no entry, or either operator is `$rename`,
 * whose entry is a path, not a value; where `to` doesn't take the value, as the parse refuses it.
 */
export function moveEntry<TUpdate extends UpdateTree>(update: TUpdate, from: { readonly op: UpdateClause['op'], readonly path: FieldPath | string }, to: UpdateClause['op']): TUpdate {
	assertTree('moveEntry', update, 'update');

	const tree = operatorsOf(update, 'moveEntry');
	const raw = typeof from.path === 'string' ? from.path : from.path.raw;
	const clause = tree.clauses.find(each => each.op === from.op);
	const entry = clause?.entries.find(each => each.path.raw === raw);

	if (!clause || !entry) throw new ClauseError('TransformRefused', raw, `The update has no ${from.op} entry at '${raw}' to move`);
	if (from.op === '$rename' || to === '$rename') throw new ClauseError('TransformRefused', raw, 'moveEntry moves a value: $rename\'s entry is a path');
	if (to === from.op) return update;

	const written = serializeUpdate({ arrayFilters: [], clauses: [{ entries: [entry], op: from.op }], form: 'operators', kind: 'update' }) as Record<string, Record<string, unknown>>;
	const without = tree.clauses.flatMap(each => (each !== clause ? [each] : each.entries.length === 1 ? [] : [{ entries: each.entries.filter(item => item !== entry), op: each.op }]));

	// The value is the tree's own already: it isn't copied again.
	return kept(withEntry(tree, without, { op: to, path: raw, value: written[from.op]![raw] }, true), update) as TUpdate;
}

function operatorsOf(update: UpdateTree, name: string): OperatorUpdateTree {
	if (update.form === 'pipeline') throw new ClauseError('TransformRefused', '', `${name} takes an update of operators; a pipeline's writes sit in its stages`);

	return update;
}

/**
 * `update` without the entries `test` claims: at a path a matcher matches (by `exact` or `within`; at either end of a
 * `$rename`), or those a test of `(entry, clause)` claims. A clause left empty is dropped, and an array filter no path
 * names any longer. An update left with no entry comes back `undefined`: `{}` would replace the row, so the caller
 * skips the write.
 */
export function removeEntries<TUpdate extends UpdateTree>(update: TUpdate, test: EntryTest): TUpdate | undefined {
	assertTree('removeEntries', update, 'update');

	if (typeof test !== 'function') assertTransformMatch(test);

	const tree = operatorsOf(update, 'removeEntries');
	const clauses = tree.clauses.flatMap((clause) => {
		const entries = clause.entries.filter(entry => !isClaimed(test, entry, clause));

		if (entries.length === clause.entries.length) return [clause];

		return entries.length === 0 ? [] : [{ entries, op: clause.op }];
	});
	const isChanged = clauses.length !== tree.clauses.length || clauses.some((clause, index) => clause !== tree.clauses[index]);

	if (!isChanged) return update;

	const next = withClauses(tree, clauses);

	return next && kept(next, update) as TUpdate;
}

/**
 * `update` with the entry `entry.op` has at `entry.path` set to `entry.value`, as `{ [op]: { [path]: value } }` reads:
 * replacing the entry `op` has there, or added after `op`'s others (a clause of `op` added last when it has none). The
 * same tree comes back where that entry is there already. Refused where mongod would refuse the result: a conflict with
 * another path, an array filter `path` names that `update` lacks, a depth past an update's. On a tree read with
 * `ignoreUndefined`, the value is read so too, and an `undefined` one, which reads as no entry, is refused
 * (`TransformRefused`).
 */
export function setEntry<TUpdate extends UpdateTree>(update: TUpdate, entry: NewEntry): TUpdate {
	assertTree('setEntry', update, 'update');

	const tree = operatorsOf(update, 'setEntry');
	const next = asCaller('setEntry', () => withEntry(tree, tree.clauses, entry));

	return next === tree ? update : kept(next, update) as TUpdate;
}

/**
 * `update` with `clauses`, its array filters kept where a path still names their identifier and dropped where none
 * does (mongod refuses an unused one). An update left with no entry is `undefined`.
 */
function withClauses(update: OperatorUpdateTree, clauses: readonly UpdateClause[]): OperatorUpdateTree | undefined {
	if (clauses.length === 0) return undefined;

	const used = new Set<string>();

	for (const { entries } of clauses) {
		for (const entry of entries) {
			for (const path of entry.op === '$rename' ? [entry.path, entry.to] : [entry.path]) {
				for (const segment of path.segments) if (segment.kind === 'filtered') used.add(segment.identifier);
			}
		}
	}

	const arrayFilters = update.arrayFilters.filter(entry => 'kind' in entry || used.has(entry.identifier));
	const next: OperatorUpdateTree = { ...update, arrayFilters: arrayFilters.length === update.arrayFilters.length ? update.arrayFilters : arrayFilters, clauses };

	assertArrayFilterUse(next);

	return next;
}

/**
 * `tree` with `clauses`, `entry` parsed alone and set among them; `tree` itself where it changes nothing. Its value is
 * copied as a parse copies one, unless it is the tree's own (`isOwn`).
 */
function withEntry(tree: OperatorUpdateTree, clauses: readonly UpdateClause[], entry: NewEntry, isOwn = false): OperatorUpdateTree {
	const options = optionsOf(tree);
	const raw = typeof entry.path === 'string' ? entry.path : entry.path.raw;
	const identifiers = new Set([...raw.matchAll(/\$\[([^\]]+)\]/g)].map(([, identifier]) => identifier));
	const filters = tree.arrayFilters.filter(each => !('kind' in each) && identifiers.has(each.identifier));
	const given = { [entry.op]: { [raw]: entry.value } };
	// Every entry sits two levels down, under its operator: alone, it nests as deep as among the others.
	const statement = isOwn ? given : copyChecked(given, '', 'update', undefined, options.ignoreUndefined ? UpdateUndefinedKeys : undefined) as typeof given;

	if (isOwn) assertDepth(given, '', 'update');

	const parsed = parseOperatorUpdate(statement, { arrayFilters: filters.map(each => ('kind' in each ? each.value : serializeFilter(each.filter))), resolve: options.resolve, variables: options.variables });
	const [added] = parsed.clauses[0]!.entries;

	if (!added) throw new ClauseError('TransformRefused', raw, `The entry's value is undefined, which this tree reads as no entry: removeEntries removes one`);
	const at = clauses.findIndex(clause => clause.op === entry.op);
	let next: UpdateClause[];

	if (at < 0) {
		next = [...clauses, { entries: [added!], op: entry.op }];
	} else {
		const { entries } = clauses[at]!;
		const same = entries.findIndex(each => each.path.raw === raw);

		if (same >= 0 && clauses === tree.clauses && isSameEntry(entries[same]!, added!)) return tree;

		const updated = same < 0 ? [...entries, added!] : entries.map((each, index) => (index === same ? added! : each));

		next = clauses.map((clause, index) => (index === at ? { entries: updated, op: entry.op } : clause));
	}

	assertNoConflicts(next);

	const result: OperatorUpdateTree = { ...tree, clauses: next };

	if (options.upsert) assertUpsertDepth({ ...result, clauses: [{ entries: [added!], op: entry.op }] });

	return result;
}

/**
 * `update` without the clauses of the operators `ops`: an update's clauses of operators, a pipeline's stages. An array
 * filter no path names any longer is dropped. An update of operators left with none comes back `undefined`, so the
 * caller skips the write; a pipeline left empty stays (it changes nothing).
 */
export function withoutUpdateOperator<TUpdate extends UpdateTree>(update: TUpdate, ops: ReadonlySet<string>): TUpdate | undefined {
	if (update.form === 'pipeline') {
		const stages = update.stages.filter(stage => !ops.has(stage.op));

		return stages.length === update.stages.length ? update : kept({ ...update, stages }, update);
	}

	const clauses = update.clauses.filter(clause => !ops.has(clause.op));

	if (clauses.length === update.clauses.length) return update;

	const next = withClauses(update, clauses);

	return next && kept(next, update) as TUpdate;
}
