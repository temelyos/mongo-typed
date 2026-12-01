/**
 * What every grammar's part of `mapPaths` shares: the renames at work, how they match a path, the translation of paths
 * from a filter's own root, and the reads a rename must not leave behind.
 */
import type { ExpressionNode } from '../../expression/nodes.js';
import type { ExpressionAnalysis } from '../../expression/reads.js';
import type { TreeOptions } from '../../shared/raw.js';
import type { Translate } from '../expressions.js';

import { ClauseError, isClauseError } from '../../errors.js';
import { assertReferenceLength } from '../../expression/parse.js';
import { readsWithObjects } from '../../expression/reads.js';
import { childPath, fieldOfSegments, FieldPath, joinFieldPaths, parsePath, PathGrammar, Segment, SegmentResolver } from '../../path.js';
import { isPlainObject } from '../../shared/objects.js';
import { isPositionalSegment } from '../../shared/segments.js';

/** How `mapPaths` reads a renamed path: `resolve`, another schema's, for a move into it. */
export interface MapPathsOptions {
	readonly resolve?: SegmentResolver
}

/** The renames at work: the schemas paths are read by, and what the tree reads that no rewrite reaches. */
export interface Mapping {
	readonly options: TreeOptions,
	readonly reads: Reads,
	readonly renames: readonly PathRename[],
	/** The schema renamed paths are read by: the one given, or the tree's. */
	readonly resolve: SegmentResolver | undefined
}

/** A prefix rename: `from` and everything below it moved to `to`; `from: ''` prefixes the whole row. */
export interface PathRename {
	readonly from: string,
	readonly to: string
}

/** Of each segment of a path, whether a rename passes through it: a positional, an index; digits no schema reads, either. */
type Reading = readonly boolean[];

/** What the tree touches, gathered as the renames walk it; every path its own. */
export interface Reads {
	/**
	 * Reads relative to a base the rewrite does reach: below a variable standing for a path (`$$this.sku` over
	 * `$lines`), the keys of a value compared or stored at a path. Each is touched as a `read` too.
	 */
	readonly relative: { readonly base: FieldPath, readonly below: readonly string[] }[],
	/** Each path the tree touches, and how. */
	readonly touched: { readonly how: Touch, readonly path: FieldPath }[],
	/** Why no rename can be followed, where the tree reads what no path traces. */
	unknowable?: string
}

/** The paths of one filter, from its own root: the row's, an array filter's identifier, a `$pull`'s element. */
export interface Space {
	/** `raw`, a path of the space, read below `base`. */
	read(raw: string, base: FieldPath): FieldPath,
	/** The schema `read` reads by, its prefix relative to the space as `read`'s is: what a value key is declared as. */
	readonly resolve: SegmentResolver | undefined,
	/** A path of the space as the paths of the row it names: one, or for an array filter's field, one per list it filters. */
	readonly rowsOf: (path: FieldPath) => readonly FieldPath[],
	readonly translate: Translate
}

/**
 * How the tree touches a path: `read` (a filter's field, an element's, a `$sort` key, a size or a type asked, a read
 * relative to a base), `whole` (a reference, an object compared whole, a deferred key: every change below it shows),
 * `written` (an update's entry), `shown` (what a projection's path shows or hides).
 */
export type Touch = 'read' | 'shown' | 'whole' | 'written';

const MAX_READINGS = 64;

function assertFieldsAlone(raw: string, resolve: SegmentResolver | undefined): void {
	if (raw === '') return;

	const segment = parsePath(raw, 'update', { resolve }).segments.find(each => isPositionalSegment(each) || each.kind === 'index' || each.kind === 'digits');

	if (segment) throw refused(raw, `The rename path '${raw}' names '${segment.text}', ${segment.kind === 'digits' ? 'which no schema reads as a key' : 'a position'}: renames name fields and record keys alone`);
}

/**
 * Refuses the renames where the tree would no longer touch what it touched: any rename, where it reads what no path
 * traces; a relative read moved apart from its base. Then, for each path P it touches that no `from` moves, as the
 * renames move stored data:
 * - landing: a `to` at, above or below P puts data onto it;
 * - leaving: a `from` strictly below P takes data out of it, to a `to` outside it.
 * A move inside P (`from` and `to` both strictly below it) changes P no more than the paths below it say, so it passes,
 * except where P is read whole. Leaving is refused only where P is read whole, written or shown: a read of a field (a
 * size, a type, a comparison with a value) sees the paths below it through their own reads.
 */
export function assertFollowed(mapping: Mapping): void {
	const { relative, touched, unknowable } = mapping.reads;
	const froms = mapping.renames.map(({ from }) => split(from));
	const tos = mapping.renames.map(({ to }) => split(to));
	const fromAt = (index: number) => mapping.renames[index]!.from || 'the row';

	if (froms.length === 0) return;
	if (unknowable) throw refused('', `${unknowable}: no rename can be followed`);

	const sites: { at: string[], how: Touch, raw: string }[] = [];

	for (const { base, below } of relative) {
		for (const reading of readingsOf(base)) {
			const at = fieldsOf(base, reading);
			const path = [...at, ...below];
			const from = froms.findIndex(each => isBelow(each, at) && overlaps(each, path));

			if (from >= 0) throw refused(path.join('.'), `The rename of '${fromAt(from)}' moves part of '${path.join('.')}', read relative to '${base.raw}', but not '${base.raw}' itself`);
			sites.push({ at: path, how: 'read', raw: path.join('.') });
		}
	}
	for (const { how, path } of touched) {
		for (const reading of readingsOf(path)) sites.push({ at: fieldsOf(path, reading), how, raw: path.raw });
	}

	for (const { at, how, raw } of sites) {
		if (froms.some(from => isAtOrBelow(at, from))) continue;

		for (const [index, { from, to }] of mapping.renames.entries()) {
			const isInside = isBelow(froms[index]!, at) && isBelow(tos[index]!, at) && how !== 'whole';

			if (isInside) continue;
			if (overlaps(tos[index]!, at)) throw refused(raw, `'${raw}' (${how}) stays where it is: the rename of '${from || 'the row'}' to '${to}' would move data onto it`);
			if (isBelow(froms[index]!, at) && how !== 'read') throw refused(raw, `'${raw}' (${how}) stays where it is: the rename of '${from}' to '${to}' would move data out of it`);
		}
	}
}

/**
 * Refuses `mapping`'s renames where one names no field (an empty `to`, a positional segment, an index, digits no
 * schema reads as a key), or two overlap: one `from` at or below another, or one `to` at or below another.
 */
export function assertRenames(mapping: Mapping): void {
	const { renames } = mapping;

	for (const [index, { from, to }] of renames.entries()) {
		if (to === '' && from !== '') throw refused(from, `The rename of '${from}' names no path to move it to`);
		assertFieldsAlone(from, mapping.options.resolve);
		assertFieldsAlone(to, mapping.resolve);

		for (const other of renames.slice(index + 1)) {
			if (overlaps(split(other.from), split(from))) throw refused(from, `The renames of '${from || 'the row'}' and '${other.from || 'the row'}' overlap: one lies at or below the other`);
			if (overlaps(split(other.to), split(to))) throw refused(to, `The renames to '${to}' and '${other.to}' overlap: one lies at or below the other`);
		}
	}
}

/** The space of the elements of the array at `from` (and, renamed, at `to`): its paths read below them. */
export function elementSpace(mapping: Mapping, from: FieldPath, to: FieldPath, prefix: readonly string[]): Space {
	// The array may sit below a positional segment (`xs.$.items`): its whole paths are read as an update's.
	const translate = rootTranslate(mapping, 'update');

	const { resolve } = mapping;

	return {
		read: (raw, base) => parsePath(raw, 'filter', { prefix: [...prefix, ...texts(base)], resolve }),
		resolve: resolve && ((at, text) => resolve([...prefix, ...at], text)),
		rowsOf: path => [joinFieldPaths(from, path)],
		translate: keepingValueKeys((path) => {
			// An element's field named '' no whole path of an update can spell: the rename can't follow it there.
			if (path.segments.some(segment => segment.text === '') && translate(joinFieldPaths(from, { field: '', raw: '', segments: [] }))) throw refused(path.raw, `The rename moves the list '${from.raw}', whose elements the clause reads by a field named ''`);

			const moved = translate(joinFieldPaths(from, path));

			if (!moved) return undefined;
			if (!moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);

			return parsePath(moved.raw.slice(to.raw.length + 1), 'filter', { prefix, resolve: mapping.resolve });
		})
	};
}

/** The segments of `path` a rename matches in `reading`: those it doesn't pass through. */
function fieldsOf(path: FieldPath, reading: Reading): string[] {
	return path.segments.filter((_, index) => !reading[index]).map(({ text }) => text);
}

/**
 * What `expression` reads, gathered into `mapping`'s reads. Plain references (`'$a'`, `'$$ROOT.a'`, `'$$CURRENT.a'`)
 * are rewritten; reads below a variable standing for a path and the keys of an object compared directly with a plain
 * reference are relative to a base the rewrite reaches. What no path traces leaves the tree unknowable, so any rename
 * is refused: a read by name, the row read whole or through an alias, a system variable rebound, a variable standing
 * for a computed value, an object written anywhere else.
 */
export function gatherReads(expression: ExpressionNode, mapping: Mapping): void {
	const found = readsWithObjects(expression);
	const gathered = mapping.reads;
	// Aggregation reads every segment of a path as a field name, digits included.
	const pathOf = (raw: string) => parsePath(raw, 'expression');

	gathered.unknowable ??= unknowableOf(found);
	if (gathered.unknowable) return;

	for (const { path, value } of found.compared) relativeKeys(mapping, pathOf(path), value);
	for (const { base, below } of found.through) gathered.relative.push({ base: pathOf(base!), below: below === '' ? [] : below.split('.') });

	// What is read whole, less what is read for its shape alone (a size, a type), which is only read.
	const shapeOnly = [...found.shapeOnlyPaths];

	for (const path of found.paths) {
		const at = shapeOnly.indexOf(path);

		if (at >= 0) {
			shapeOnly.splice(at, 1);
			touch(mapping, 'read', pathOf(path));
		} else {
			touch(mapping, 'whole', pathOf(path));
		}
	}
}

/** Whether `path` is `base`, or lies below it (`[]`, the row, above every path). */
function isAtOrBelow(path: readonly string[], base: readonly string[]): boolean {
	return base.length <= path.length && base.every((text, index) => path[index] === text);
}

/** Whether `path` lies strictly below `base`. */
function isBelow(path: readonly string[], base: readonly string[]): boolean {
	return base.length < path.length && isAtOrBelow(path, base);
}

function joined(base: string, below: string): string {
	return base === '' ? below : `${base}.${below}`;
}

/**
 * `translate`, carrying a path's value keys (a DBRef's own fields, below an element), which no path names, after what
 * holds them: that moves, and they with it. Value keys alone, at an element's own place, move with the element.
 */
export function keepingValueKeys(translate: Translate): Translate {
	return (path) => {
		const [head, keys] = splitValueKeys(path);

		if (keys.length === 0) return translate(path);
		if (head.segments.length === 0) return undefined;

		const moved = translate(head);

		return moved && withSegments(moved, keys);
	};
}

/** The key paths inside `value`, below it: each key of an object, at any depth, through lists (their indexes left out). */
function keyPaths(value: unknown, at: readonly string[] = [], found: string[][] = []): string[][] {
	if (Array.isArray(value)) {
		for (const item of value) keyPaths(item, at, found);
	} else if (isPlainObject(value)) {
		for (const [key, item] of Object.entries(value)) {
			// A DBRef's `$ref` and `$id` are no fields.
			if (key.startsWith('$')) continue;

			// A dotted key (`{ 'a.b': 1 }`) is read as the path it spells.
			const path = [...at, ...key.split('.')];

			found.push(path);
			keyPaths(item, path, found);
		}
	}

	return found;
}

/** Whether one path is the other, or lies below it. */
function overlaps(a: readonly string[], b: readonly string[]): boolean {
	return isAtOrBelow(a, b) || isAtOrBelow(b, a);
}

/**
 * The readings of `path` a rename matches it by: positional and index segments passed through, digits no schema reads
 * taken both ways.
 */
function readingsOf(path: FieldPath): Reading[] {
	let readings: boolean[][] = [[]];

	for (const segment of path.segments) {
		const ways = segment.kind === 'digits' ? [true, false] : [isPositionalSegment(segment) || segment.kind === 'index'];

		readings = readings.flatMap(reading => ways.map(way => [...reading, way]));
		if (readings.length > MAX_READINGS) throw refused(path.raw, `'${path.raw}' holds too many digits no schema reads as an index or a key to rename`);
	}

	return readings;
}

/** `mapping`'s renames for the paths an expression reads: each from the root, read in the expression grammar, held to its length. */
export function referenceTranslate(mapping: Mapping): Translate {
	const translate = rootTranslate(mapping, 'expression');

	return (path) => {
		const moved = translate(path);

		if (moved) assertReferenceLength(moved, moved.raw);

		return moved;
	};
}

export function refused(path: string, detail: string): ClauseError {
	return new ClauseError('TransformRefused', path, detail);
}

/** Each key path inside `value`, a value the tree compares or stores at `base`, as a read relative to `base`: no rewrite reaches inside a value. */
export function relativeKeys(mapping: Mapping, base: FieldPath, value: unknown): void {
	for (const below of keyPaths(value)) mapping.reads.relative.push({ base, below });
}

/** `path` renamed, the same in every reading of it; refused where its digits, read as an index or as a key, would go apart. */
function renamed(path: FieldPath, renames: readonly PathRename[]): string | undefined {
	const outcomes = readingsOf(path).map((reading) => {
		try {
			return { to: renamedIn(path, reading, renames) };
		} catch (error) {
			if (isClauseError(error)) return { error };
			throw error;
		}
	});
	const [first] = outcomes as [typeof outcomes[number]];

	if (outcomes.some(each => each.to !== first.to || each.error?.detail !== first.error?.detail)) {
		throw refused(path.raw, `'${path.raw}' holds digits no schema reads as an index or a key, and the renames take the two readings apart: read the tree by a schema that tells them apart`);
	}
	if (first.error) throw first.error;

	return first.to;
}

/**
 * `path` renamed in `reading`: the rename whose `from` is at or above it, its `from` part written as `to`;
 * `undefined` where none is. A rename reaching through a positional or index segment may rename only what lies below
 * the last one, which keeps the list it names in place; otherwise it is refused.
 */
function renamedIn(path: FieldPath, reading: Reading, renames: readonly PathRename[]): string | undefined {
	const fields = path.segments.flatMap((segment, index) => (reading[index] ? [] : [{ index, text: segment.text }]));

	for (const { from, to } of renames) {
		if (from === '') return joined(to, path.raw);

		const parts = from.split('.');

		if (parts.length > fields.length || parts.some((part, index) => fields[index]!.text !== part)) continue;

		const end = fields[parts.length - 1]!.index + 1;
		const tail = path.segments.slice(end).map(({ text }) => text);
		const last = reading.slice(0, end).lastIndexOf(true);

		if (last < 0) return [to, ...tail].join('.');

		const kept = fields.filter(({ index }) => index < last).length;
		const list = parts.slice(0, kept).join('.');
		const targets = to.split('.');

		if (targets.length <= kept || targets.slice(0, kept).some((target, index) => target !== parts[index])) {
			throw refused(path.raw, `The rename of '${from}' to '${to}' reaches through '${path.segments[last]!.text}' of '${path.raw}', which keeps the list '${list}' in place: only a \`to\` below '${list}' passes`);
		}

		return [...path.segments.slice(0, last + 1).map(({ text }) => text), ...targets.slice(kept), ...tail].join('.');
	}

	return undefined;
}

/** `mapping`'s renames as a translation of paths from the root, a path renamed read in `grammar`, by the target schema or, `isSchemaRead` false, without. */
export function rootTranslate(mapping: Mapping, grammar: PathGrammar, isSchemaRead = true, check?: (raw: string) => void): Translate {
	const resolve = isSchemaRead ? mapping.resolve : undefined;

	return keepingValueKeys((path) => {
		const next = renamed(path, mapping.renames);

		if (next === undefined || next === path.raw) return undefined;
		check?.(next);

		return parsePath(next, grammar, { resolve });
	});
}

function split(raw: string): string[] {
	return raw === '' ? [] : raw.split('.');
}

/** `path` split at its first value key: the path holding it, and the value keys' segments, none where it holds none. */
export function splitValueKeys(path: FieldPath): [FieldPath, Segment[]] {
	const cut = path.segments.findIndex(segment => segment.kind === 'valueKey');

	if (cut < 0) return [path, []];

	const head = path.segments.slice(0, cut);

	return [{ field: fieldOfSegments(head), raw: head.map(segment => segment.text).join('.'), segments: head }, path.segments.slice(cut)];
}

/** The segments of `path` a schema reads by: its positional ones left out. */
export function texts(path: FieldPath): string[] {
	return path.segments.filter(segment => !isPositionalSegment(segment)).map(segment => segment.text);
}

/** Records that the tree touches `path`, as `how` says. */
export function touch(mapping: Mapping, how: Touch, path: FieldPath): void {
	mapping.reads.touched.push({ how, path });
}

/** Why no rename can be followed, where what `found` reads is something no path traces. */
function unknowableOf(found: ExpressionAnalysis): string | undefined {
	if (found.isByName) return 'An expression reads a field by a name it holds as data';
	if (found.isRebound) return 'An expression rebinds a system variable';
	if (found.paths.includes('') || found.through.some(({ base }) => base === '')) return 'An expression reads the row whole, or through an alias';
	if (found.through.some(({ base }) => base === undefined)) return 'An expression reads below a value computed from the row';
	if (found.isObjectWritten) return 'An expression writes an object, whose keys may name fields below no path it traces';

	return undefined;
}

/** `path` and `segments` below it. */
export function withSegments(path: FieldPath, segments: readonly Segment[]): FieldPath {
	return segments.reduce((at, segment) => childPath(at, segment), path);
}
