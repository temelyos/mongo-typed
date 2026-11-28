/**
 * `mapPaths`: rename or move every path a filter, an update of operators or a projection reads or writes. Each returns
 * a new tree, sharing every node whose paths stay, and the same tree when no path changes.
 */
import type { ConditionNode, ElementMatchNode, FilterClause, FilterTree } from '../filter/nodes.js';
import type { ProjectionEntry, ProjectionTree } from '../projection/nodes.js';
import type { TreeOptions } from '../shared/raw.js';
import type { ArrayFilterEntry, OperatorUpdateTree, UpdateClause, UpdateEntry, UpdateTree } from '../update/nodes.js';
import type { Translate, UnfollowedReads } from './expressions.js';

import { ClauseError } from '../errors.js';
import { MAX_FIELD_PATH } from '../expression/parse.js';
import { serializeExpression } from '../expression/serialize.js';
import { MAX_FILTER_PATH } from '../filter/parse.js';
import { FieldPath, joinFieldPaths, parsePath, PathGrammar, SegmentResolver } from '../path.js';
import { assertNoCollision, assertStageFieldPath, ModeLeaf, projectionMode } from '../projection/parse.js';
import { kept } from '../shared/brand.js';
import { defineField, isPathUnder, isPlainObject, ownEntries, Plain } from '../shared/objects.js';
import { PathTrie } from '../shared/path-trie.js';
import { optionsOf, readWith } from '../shared/raw.js';
import { isPositionalSegment } from '../shared/segments.js';
import { mapList } from '../shared/walk.js';
import { assertNoConflicts, assertPushSort, assertRenameTarget } from '../update/operators.js';
import { assertUpsertDepth } from '../update/upsert.js';
import { mapExpressionPaths, unfollowedReads } from './expressions.js';

/** What a path a {@link mapPaths} map is given is. Every path it is given is a path from the root. */
export interface PathSite {
	/**
	 * `field` a filter's field (an element filter's, a deferred clause's key, a projection's), `entry` an update's path,
	 * `renameTarget` a `$rename`'s target, `reference` a path an expression reads (`'$path'`, `'$$ROOT.path'`),
	 * `arrayFilter` an array filter's field, written as the list it filters (`lines.$[l].qty` for `l.qty`).
	 */
	readonly role: 'arrayFilter' | 'entry' | 'field' | 'reference' | 'renameTarget'
}

/** What a map returns: a path, written or parsed, or `undefined` to keep the one given. */
export type PathMap = (path: FieldPath, site: PathSite) => FieldPath | string | undefined;

/** A map at work: the schema new paths are read by, the paths it moved, and what the tree reads that no move can follow. */
interface Mapping {
	readonly map: PathMap,
	/** Each path moved, from where to where, both from the root. */
	readonly moved: { readonly from: string, readonly to: string }[],
	readonly options: TreeOptions,
	readonly reads: UnfollowedReads,
	readonly resolve: SegmentResolver | undefined
}

/** How {@link mapPaths} reads a path a map returns as a string: `resolve`, another schema's, for a move into it. */
export interface MapPathsOptions {
	readonly resolve?: SegmentResolver
}

/** The paths of one filter, from its own root: the row's, an array filter's identifier, a `$pull`'s element. */
interface Space {
	/** `raw`, a path of the space, read below `base`. */
	read(raw: string, base: FieldPath): FieldPath,
	readonly translate: Translate
}

/** Refuses `update` where a path names an identifier no array filter defines, or a filter's identifier no path names. */
export function assertArrayFilterUse(update: OperatorUpdateTree): void {
	const used = new Set<string>();
	const defined = new Set(update.arrayFilters.flatMap(each => ('kind' in each ? [] : [each.identifier])));

	for (const { entries } of update.clauses) {
		for (const entry of entries) {
			for (const path of entry.op === '$rename' ? [entry.path, entry.to] : [entry.path]) {
				for (const segment of path.segments) {
					if (segment.kind !== 'filtered') continue;
					used.add(segment.identifier);
					if (!defined.has(segment.identifier)) throw new ClauseError('MissingArrayFilter', path.raw, `No array filter found for identifier '${segment.identifier}' in path '${path.raw}'`);
				}
			}
		}
	}

	const unused = [...defined].find(identifier => !used.has(identifier));

	if (unused !== undefined) throw new ClauseError('UnusedArrayFilter', '', `The array filter for identifier '${unused}' was not used in the update`);
}

/** The space of the elements of the array at `from` (and, moved, at `to`): its paths read below them. */
function elementSpace(mapping: Mapping, from: FieldPath, to: FieldPath, prefix: readonly string[]): Space {
	// The array may sit below a positional segment (`xs.$.items`): its whole paths are read as an update's.
	const translate = rootTranslate(mapping, 'field', 'update');

	return {
		read: (raw, base) => parsePath(raw, 'filter', { prefix: [...prefix, ...texts(base)], resolve: mapping.resolve }),
		translate: (path) => {
			const moved = translate(joinFieldPaths(from, path));

			if (!moved) return undefined;
			if (!moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);

			return parsePath(moved.raw.slice(to.raw.length + 1), 'filter', { prefix, resolve: mapping.resolve });
		}
	};
}

/** Each `$[identifier]` of `clauses`: the lists it filters, as written up to it, and how a schema reads its fields. */
function listsOf(clauses: readonly UpdateClause[], resolve: SegmentResolver | undefined): { lists: Map<string, string[]>, read: Map<string, SegmentResolver | undefined> } {
	const lists = new Map<string, string[]>();
	const read = new Map<string, SegmentResolver | undefined>();

	for (const { entries } of clauses) {
		for (const { path } of entries) {
			const below: string[] = [];

			for (const [index, segment] of path.segments.entries()) {
				if (segment.kind === 'filtered') {
					const list = path.segments.slice(0, index + 1).map(each => each.text).join('.');
					const known = lists.get(segment.identifier) ?? [];
					const prefix = [...below];

					if (!known.includes(list)) known.push(list);
					lists.set(segment.identifier, known);
					// An identifier's fields are read below the list it first filters, as the parse reads them.
					if (!read.has(segment.identifier)) read.set(segment.identifier, resolve && ((at, text) => (at.length === 0 ? { isDeclared: true, kind: 'field' } : resolve([...prefix, ...at.slice(1)], text))));
				}
				if (!isPositionalSegment(segment)) below.push(segment.text);
			}
		}
	}

	return { lists, read };
}

/**
 * An array filter's fields moved: `map` is given each as the lists it filters (`lines.$[l].qty` for `l.qty`), once
 * per list the update names it by; the new path's part after `$[l]` is the field, the same for every list, or refused.
 */
function mapArrayFilter(entry: ArrayFilterEntry, lists: ReadonlyMap<string, readonly string[]>, read: ReadonlyMap<string, SegmentResolver | undefined>, mapping: Mapping): ArrayFilterEntry {
	if ('kind' in entry) return entry;

	const { identifier } = entry;
	const resolve = read.get(identifier);
	const translate: Translate = (path) => {
		const rest = path.raw.slice(identifier.length + 1);
		let found: string | undefined;

		for (const list of lists.get(identifier) ?? []) {
			const whole = parsePath(rest ? `${list}.${rest}` : list, 'update', { resolve: mapping.resolve });
			const next = mapping.map(whole, { role: 'arrayFilter' });
			const moved = next === undefined ? whole : typeof next === 'string' ? parsePath(next, 'update', { resolve: mapping.resolve }) : next;
			const at = moved.segments.findIndex(segment => segment.kind === 'filtered' && segment.identifier === identifier);

			if (at < 0) throw refused(moved.raw, `'${moved.raw}' no longer names $[${identifier}], whose array filter reads '${path.raw}'`);

			const field = [identifier, ...moved.segments.slice(at + 1).map(segment => segment.text)].join('.');

			if (found !== undefined && found !== field) throw refused(path.raw, `The lists $[${identifier}] filters move '${path.raw}' apart: '${found}' and '${field}'`);
			found = field;
		}

		if (found === undefined || found === path.raw) return undefined;
		mapping.moved.push({ from: path.raw, to: found });

		return parsePath(found, 'arrayFilter', { resolve });
	};
	const space: Space = { read: (raw, base) => parsePath(raw, 'arrayFilter', { prefix: texts(base), resolve }), translate };
	const filter = mapFilter(entry.filter, space, undefined, undefined, mapping);

	return filter === entry.filter ? entry : { ...entry, filter };
}

function mapCondition(condition: ConditionNode, space: Space, from: FieldPath | undefined, to: FieldPath | undefined, mapping: Mapping): ConditionNode {
	if (condition.kind === 'equals') return condition;

	const ops = mapList(condition.ops, (node) => {
		switch (node.op) {
			case '$all': {
				const items = mapList(node.items, (item) => {
					if (item.kind !== 'elemMatch') return item;

					const match = mapElementMatch(item.match, space, from, to, mapping);

					return match === item.match ? item : { kind: 'elemMatch' as const, match };
				});

				return items === node.items ? node : { items, op: '$all' as const };
			}
			case '$elemMatch': {
				const match = mapElementMatch(node.match, space, from, to, mapping);

				return match === node.match ? node : { match, op: '$elemMatch' as const };
			}
			case '$not': {
				const inner = mapCondition(node.condition, space, from, to, mapping);

				return inner === node.condition ? node : { condition: inner, op: '$not' as const };
			}
			default: return node;
		}
	});

	return ops === condition.ops ? condition : { kind: 'operators', ops };
}

/** A deferred clause's key moved whole, read without a schema (it isn't the filter's), its prefix moved alike. */
function mapDeferred(clause: Extract<FilterClause, { kind: 'deferred' }>, mapping: Mapping): FilterClause {
	const path = rootTranslate(mapping, 'field', 'filter', false)(clause.path) ?? clause.path;
	const prefix = rootTranslate(mapping, 'field', 'filter')(clause.prefix) ?? clause.prefix;

	if (path === clause.path && prefix === clause.prefix) return clause;
	if (!path.raw.startsWith(`${prefix.raw}.`)) throw refused(path.raw, `The deferred clause at '${path.raw}' would leave its prefix '${prefix.raw}'`);
	if (path.segments.length > MAX_FILTER_PATH) throw new ClauseError('InvalidClause', path.raw, 'FieldPath is too long');

	return { kind: 'deferred', path, prefix, value: clause.value };
}

function mapElementMatch(match: ElementMatchNode, space: Space, from: FieldPath | undefined, to: FieldPath | undefined, mapping: Mapping): ElementMatchNode {
	if (match.kind === 'condition') {
		const condition = mapCondition(match.condition, space, from, to, mapping);

		return condition === match.condition ? match : { condition, kind: 'condition' };
	}

	const filter = mapFilter(match.filter, space, from, to, mapping);

	return filter === match.filter ? match : { filter, kind: 'filter' };
}

/**
 * `filter`'s paths, read below `from` in `space`, moved: each one's path from the space's root given to `space`, the new
 * one put back below `to`, where the filter now sits. Refused where it would leave `to`, or two clauses would share a key.
 */
function mapFilter<TFilter extends FilterTree>(filter: TFilter, space: Space, from: FieldPath | undefined, to: FieldPath | undefined, mapping: Mapping): TFilter {
	const clauses = mapList(filter.clauses, (clause): FilterClause => {
		switch (clause.kind) {
			case 'deferred': return mapDeferred(clause, mapping);
			case 'expr': {
				unfollowedReads(clause.expression, mapping.reads);

				const expression = mapExpressionPaths(clause.expression, referenceTranslate(mapping));

				return expression === clause.expression ? clause : { expression, kind: 'expr' };
			}
			case 'field': {
				const whole = joinFieldPaths(from, clause.path);
				const moved = space.translate(whole);
				let path = clause.path;

				if (moved) {
					if (to && !moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);
					path = to ? space.read(moved.raw.slice(to.raw.length + 1), to) : moved;
					if ((to ? to.segments.length : 0) + path.segments.length > MAX_FILTER_PATH) throw new ClauseError('InvalidClause', path.raw, 'FieldPath is too long');
				}

				const condition = mapCondition(clause.condition, space, whole, joinFieldPaths(to, path), mapping);

				return path === clause.path && condition === clause.condition ? clause : { condition, kind: 'field', path };
			}
			case 'logical': {
				const arms = mapList(clause.arms, arm => mapFilter(arm, space, from, to, mapping));

				return arms === clause.arms ? clause : { arms, kind: 'logical', op: clause.op };
			}
			case 'operator':
				if (clause.op === '$where' || clause.op === '$jsonSchema') mapping.reads.isByName = true;
				return clause;
		}
	});

	if (clauses === filter.clauses) return filter;

	const keys = new Set<string>();

	for (const clause of clauses) {
		const key = clause.kind === 'field' || clause.kind === 'deferred' ? clause.path.raw : clause.kind === 'expr' ? '$expr' : clause.op;

		if (keys.has(key)) throw new ClauseError('PathConflict', key, `The filter would name '${key}' twice`);
		keys.add(key);
	}

	return { ...filter, clauses };
}

/**
 * `tree` with each path `map` returns another for moved there, `map` given each path from the root: a filter's fields
 * (through logical arms, below element filters, a deferred clause's key whole) and the paths its `$expr` reads; an
 * update's paths, `$rename` targets, `$pull` conditions' and `$push` `$sort`s' fields, and its array filters' fields,
 * written as the lists they filter; a projection's paths (a nested entry whose leaves move written as dotted keys),
 * its `$elemMatch`es' fields and the paths its expressions read. A path below an array filter, an element filter or a
 * `$pull` must stay below it. A string `map` returns is read by the tree's schema, or by `options.resolve` for a move into
 * another one, which the tree is then read by. Refused (`TransformRefused`): a tree that reads a field by name only
 * (`$where`, `$jsonSchema`, `$getField` and its kin, a script), whatever moves; a move while an expression reads the
 * row whole (`$$ROOT`, `$$CURRENT`, or either rebound), or reads below a path through a variable (`$$this.qty` over
 * `$lines`, a `$let` variable bound to a path) where the move lies below that path; a pipeline, whose paths sit in
 * expressions. As the parse refuses it: two paths landing on one key, a path too long, a result the grammar's rules refuse.
 */
export function mapPaths<TTree extends FilterTree | ProjectionTree | UpdateTree>(tree: TTree, map: PathMap, options: MapPathsOptions = {}): TTree {
	const stored = optionsOf(tree);
	const mapping: Mapping = { map, moved: [], options: stored, reads: { below: new Set(), isByName: false, isWholeRow: false }, resolve: options.resolve ?? stored.resolve };
	let next: TTree;

	switch (tree.kind) {
		case 'filter': {
			const space: Space = { read: (raw, base) => parsePath(raw, 'filter', { prefix: texts(base), resolve: mapping.resolve }), translate: rootTranslate(mapping, 'field', 'filter') };

			next = mapFilter(tree, space, undefined, undefined, mapping) as TTree;
			break;
		}
		case 'projection':
			next = mapProjectionPaths(tree, mapping) as TTree;
			break;
		case 'update':
			if (tree.form === 'pipeline') throw refused('', 'mapPaths takes an update of operators; a pipeline\'s paths sit in expressions');
			next = mapUpdatePaths(tree, mapping) as TTree;
			break;
	}

	const { below, isByName, isWholeRow } = mapping.reads;

	if (isByName) throw refused('', 'The clause reads a field by name only ($where, $jsonSchema, $getField and its kin, a script): mapPaths can\'t follow it');
	if (mapping.moved.length > 0 && isWholeRow) throw refused('', 'An expression reads the row whole ($$ROOT, $$CURRENT): moved paths would change what it reads');

	// A path below one a variable reads below may move only with it, its place below the variable's path kept.
	for (const base of below) {
		const to = base === '' ? '' : mapping.moved.find(({ from }) => from === base)?.to ?? base;
		const broken = mapping.moved.find(({ from, to: moved }) => isPathUnder(base, from) && moved !== (to === '' ? '' : `${to}.`) + (base === '' ? from : from.slice(base.length + 1)));

		if (broken) throw refused(broken.from, `An expression reads below '${base}' through a variable: moving '${broken.from}' can't follow it`);
	}
	if (next === tree) return tree;

	const result = kept(next, tree);

	return options.resolve ? readWith(result, { ...optionsOf(result), resolve: options.resolve }) : result;
}

function mapProjectionEntry(entry: ProjectionEntry, mapping: Mapping, path: FieldPath): ProjectionEntry {
	switch (entry.kind) {
		case 'elemMatch': {
			if (path.segments.length > 1) throw new ClauseError('InvalidClause', path.raw, 'Cannot use $elemMatch projection on a nested field.');

			const match = mapElementMatch(entry.match, elementSpace(mapping, entry.path, path, texts(path)), undefined, undefined, mapping);

			return match === entry.match && path === entry.path ? entry : { ...entry, key: path === entry.path ? entry.key : path.raw, match, path };
		}
		case 'expression': {
			unfollowedReads(entry.expression, mapping.reads);

			const expression = mapExpressionPaths(entry.expression, referenceTranslate(mapping));

			return expression === entry.expression && path === entry.path ? entry : { ...entry, expression, key: path === entry.path ? entry.key : path.raw, path };
		}
		default: return path === entry.path ? entry : { ...entry, key: path.raw, path };
	}
}

function mapProjectionPaths(projection: ProjectionTree, mapping: Mapping): ProjectionTree {
	// A stage's field paths are checked as the stage checks them, before they are read.
	const translate = projection.grammar === 'aggregation' ? rootTranslate(mapping, 'field', 'expression', true, raw => assertStageFieldPath('$project', raw)) : rootTranslate(mapping, 'field', 'projection');
	const leaves = (entry: ProjectionEntry): ProjectionEntry[] => (entry.kind === 'nested' ? entry.entries.flatMap(leaves) : [entry]);
	const entries = projection.entries.flatMap((entry) => {
		const each = leaves(entry);
		const mapped = each.map(leaf => mapProjectionEntry(leaf, mapping, translate(leaf.path) ?? leaf.path));

		if (mapped.every((leaf, index) => leaf === each[index])) return [entry];
		// A nested entry whose leaves change is written as dotted keys, one per leaf.
		if (entry.kind === 'nested') return mapped.map(leaf => (leaf.key === leaf.path.raw ? leaf : { ...leaf, key: leaf.path.raw }));

		return mapped;
	});

	if (entries.length === projection.entries.length && entries.every((entry, index) => entry === projection.entries[index])) return projection;

	const isStage = projection.grammar === 'aggregation';
	const collisions = new PathTrie();
	const modeLeaves: ModeLeaf[] = [];

	for (const leaf of entries.flatMap(leaves)) {
		// A positional `a.$` keeps an element of `a`: it collides with `a` and every path below it.
		const field = leaf.path.segments.at(-1)?.kind === 'positional' ? leaf.path.raw.slice(0, -2) : leaf.path.raw;

		if (isStage) assertStageFieldPath('$project', leaf.path.raw);
		assertNoCollision(isStage ? 'Invalid $project :: caused by :: ' : '', collisions, field);
		collisions.add(field);
		modeLeaves.push(modeLeafOf(leaf));
	}

	// A move of `_id` may change what decides the mode: it is read again, as the parse reads it.
	const mode = projectionMode(modeLeaves, isStage);

	return { ...projection, entries, mode };
}

/** `$push`'s `$sort` by the fields of its elements, those fields moved. */
function mapPushSort(entry: Extract<UpdateEntry, { form: 'each' }>, path: FieldPath, mapping: Mapping): Extract<UpdateEntry, { form: 'each' }> {
	const modifiers = mapList(entry.modifiers, (modifier) => {
		if (modifier.key !== '$sort' || !isPlainObject(modifier.value)) return modifier;

		const space = elementSpace(mapping, entry.path, path, []);
		let isChanged = false;
		const sort: Plain = {};

		for (const [key, direction] of ownEntries(modifier.value)) {
			const moved = space.translate(parsePath(key, 'filter'));
			const next = moved?.raw ?? key;

			if (moved) isChanged = true;
			if (Object.hasOwn(sort, next)) throw new ClauseError('PathConflict', next, `The $sort would name '${next}' twice`);
			defineField(sort, next, direction);
		}

		if (!isChanged) return modifier;
		assertPushSort(sort, detail => new ClauseError('InvalidOperand', path.raw, detail));

		return { key: '$sort', value: sort };
	});

	return modifiers === entry.modifiers && path === entry.path ? entry : { ...entry, modifiers, path };
}

function mapUpdatePaths(update: OperatorUpdateTree, mapping: Mapping): OperatorUpdateTree {
	const entryTranslate = rootTranslate(mapping, 'entry', 'update');
	const targetTranslate = rootTranslate(mapping, 'renameTarget', 'update');
	const clauses = mapList(update.clauses, (clause): UpdateClause => {
		const entries = mapList(clause.entries, (entry): UpdateEntry => {
			const path = entryTranslate(entry.path) ?? entry.path;

			if (path.segments.length > 255) throw new ClauseError('InvalidClause', path.raw, "Field paths cannot contain more than 255 '.'");

			switch (entry.op) {
				case '$pull': {
					const match = mapElementMatch(entry.match, elementSpace(mapping, entry.path, path, []), undefined, undefined, mapping);

					return match === entry.match && path === entry.path ? entry : { match, op: '$pull', path };
				}
				case '$rename': {
					const to = targetTranslate(entry.to) ?? entry.to;

					if (path === entry.path && to === entry.to) return entry;
					assertRenameTarget(path, to);

					return { op: '$rename', path, to };
				}
				default:
					if ('form' in entry && entry.form === 'each') return mapPushSort(entry, path, mapping);
					return path === entry.path ? entry : { ...entry, path };
			}
		});

		if (entries === clause.entries) return clause;

		const keys = new Set<string>();

		for (const { path } of entries) {
			if (keys.has(path.raw)) throw new ClauseError('PathConflict', path.raw, `The update would name '${path.raw}' twice in ${clause.op}`);
			keys.add(path.raw);
		}

		return { entries, op: clause.op };
	});
	const { lists } = listsOf(update.clauses, undefined);
	const { read } = listsOf(clauses, mapping.resolve);
	const arrayFilters = mapList(update.arrayFilters, entry => mapArrayFilter(entry, lists, read, mapping));

	if (clauses === update.clauses && arrayFilters === update.arrayFilters) return update;

	const next: OperatorUpdateTree = { ...update, arrayFilters, clauses };

	assertNoConflicts(clauses);
	assertArrayFilterUse(next);
	if (mapping.options.upsert) assertUpsertDepth(next);

	return next;
}

function refused(path: string, detail: string): ClauseError {
	return new ClauseError('TransformRefused', path, detail);
}

/** `mapping`'s map as a translation of paths from the root, a string it returns read in `grammar`, by the tree's schema or, `isSchemaRead` false, without. */
function rootTranslate(mapping: Mapping, role: PathSite['role'], grammar: PathGrammar, isSchemaRead = true, check?: (raw: string) => void): Translate {
	const resolve = isSchemaRead ? mapping.resolve : undefined;

	return (path) => {
		const next = mapping.map(path, { role });

		if (next === undefined) return undefined;

		check?.(typeof next === 'string' ? next : next.raw);

		const parsed = typeof next === 'string' ? parsePath(next, grammar, { resolve }) : next;

		if (parsed.raw === path.raw) return undefined;
		mapping.moved.push({ from: path.raw, to: parsed.raw });

		return parsed;
	};
}

/** `mapping`'s map for the paths an expression reads: each from the root, read in the expression grammar, held to its length. */
function referenceTranslate(mapping: Mapping): Translate {
	const translate = rootTranslate(mapping, 'reference', 'expression');

	return (path) => {
		const moved = translate(path);

		if (moved && moved.segments.length > MAX_FIELD_PATH) throw new ClauseError('InvalidClause', moved.raw, 'FieldPath is too long');

		return moved;
	};
}

/** `leaf` as the projection mode rules read it, as the parse reads it. */
function modeLeafOf(leaf: ProjectionEntry): ModeLeaf {
	switch (leaf.kind) {
		case 'expression': return { given: serializeExpression(leaf.expression), path: leaf.path, role: 'computed' };
		case 'flag': return { given: leaf.value, path: leaf.path, role: leaf.value ? 'included' : 'excluded' };
		default: return { given: undefined, path: leaf.path, role: 'neutral' };
	}
}

/** The segments of `path` a schema reads by: its positional ones left out. */
function texts(path: FieldPath): string[] {
	return path.segments.filter(segment => !isPositionalSegment(segment)).map(segment => segment.text);
}
