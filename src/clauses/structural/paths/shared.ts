/**
 * What every grammar's part of `mapPaths` shares: the renames at work, how they match a path, the translation of paths
 * from a filter's own root, and the reads a rename must not leave behind.
 */
import type { ExpressionNode } from '../../expression/nodes.js';
import type { TreeOptions } from '../../shared/raw.js';
import type { Translate } from '../expressions.js';

import { ClauseError, isClauseError } from '../../errors.js';
import { assertReferenceLength } from '../../expression/parse.js';
import { reads } from '../../expression/reads.js';
import { FieldPath, joinFieldPaths, parsePath, PathGrammar, SegmentResolver } from '../../path.js';
import { isPlainObject } from '../../shared/objects.js';
import { isPositionalSegment } from '../../shared/segments.js';

/** A prefix rename: `from` and everything below it moved to `to`; `from: ''` prefixes the whole row. */
export interface PathRename {
	readonly from: string,
	readonly to: string
}

/** How `mapPaths` reads a renamed path: `resolve`, another schema's, for a move into it. */
export interface MapPathsOptions {
	readonly resolve?: SegmentResolver
}

/** What the tree reads and names that no rewrite of its paths reaches, gathered as the renames walk it; every path its own. */
export interface Reads {
	/** Each deferred clause's key: moved only whole, as no rewrite reaches its value. */
	readonly deferred: FieldPath[],
	/** Each path the tree names: a filter's field, an update's entry, a projection's path, one an expression asks its shape. */
	readonly held: FieldPath[],
	/**
	 * Reads relative to a base the rewrite does reach: below a variable standing for a path (`$$this.sku` over
	 * `$lines`), the keys of a value compared or stored at a path.
	 */
	readonly relative: { readonly base: FieldPath, readonly below: readonly string[] }[],
	/** Why no rename can be followed, where the tree reads what no path traces. */
	unknowable?: string,
	/** Each path read whole (a reference, an object compared whole). */
	readonly whole: FieldPath[]
}

/** The renames at work: the schemas paths are read by, and what the tree reads that no rewrite reaches. */
export interface Mapping {
	readonly options: TreeOptions,
	readonly reads: Reads,
	readonly renames: readonly PathRename[],
	/** The schema renamed paths are read by: the one given, or the tree's. */
	readonly resolve: SegmentResolver | undefined
}

/** The paths of one filter, from its own root: the row's, an array filter's identifier, a `$pull`'s element. */
export interface Space {
	/** `raw`, a path of the space, read below `base`. */
	read(raw: string, base: FieldPath): FieldPath,
	/** A path of the space as the paths of the row it names: one, or for an array filter's field, one per list it filters. */
	readonly rowsOf: (path: FieldPath) => readonly FieldPath[],
	readonly translate: Translate
}

/** Of each segment of a path, whether a rename passes through it: a positional, an index; digits no schema reads, either. */
type Reading = readonly boolean[];

const MAX_READINGS = 64;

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

function assertFieldsAlone(raw: string, resolve: SegmentResolver | undefined): void {
	if (raw === '') return;

	const segment = parsePath(raw, 'update', { resolve }).segments.find(each => isPositionalSegment(each) || each.kind === 'index' || each.kind === 'digits');

	if (segment) throw refused(raw, `The rename path '${raw}' names '${segment.text}', ${segment.kind === 'digits' ? 'which no schema reads as a key' : 'a position'}: renames name fields and record keys alone`);
}

/**
 * Refuses the renames where a read no rewrite reaches would be left behind, or data moved in would land on a path that
 * stays: any rename, where the tree reads what no path traces; a `from` strictly below a relative read's base reaching
 * what it reads, below a path read whole, or below a deferred key; a `to` reaching a relative read that stays, landing
 * strictly below a path read or named that stays (from outside it), or at or below a deferred key that stays.
 */
export function assertFollowed(mapping: Mapping): void {
	const { deferred, held, relative, unknowable, whole } = mapping.reads;
	const froms = mapping.renames.map(({ from }) => split(from));
	const tos = mapping.renames.map(({ to }) => split(to));
	const isMoved = (path: readonly string[]) => froms.some(from => isAtOrBelow(path, from));
	const fromAt = (index: number) => mapping.renames[index]!.from || 'the row';
	const toAt = (index: number) => mapping.renames[index]!.to;

	if (froms.length === 0) return;
	if (unknowable) throw refused('', `${unknowable}: no rename can be followed`);

	for (const { base, below } of relative) {
		for (const reading of readingsOf(base)) {
			const at = fieldsOf(base, reading);
			const path = [...at, ...below];
			const from = froms.findIndex(each => isBelow(each, at) && overlaps(each, path));
			const to = isMoved(path) ? -1 : tos.findIndex(each => overlaps(each, path));

			if (from >= 0) throw refused(path.join('.'), `The rename of '${fromAt(from)}' moves part of '${path.join('.')}', read relative to '${base.raw}', but not '${base.raw}' itself`);
			if (to >= 0) throw refused(path.join('.'), `'${path.join('.')}', read relative to '${base.raw}', stays where it is: the rename to '${toAt(to)}' would move data onto it`);
		}
	}
	for (const path of whole) {
		for (const reading of readingsOf(path)) {
			const at = fieldsOf(path, reading);
			const from = froms.findIndex(each => isBelow(each, at));

			if (from >= 0) throw refused(path.raw, `'${path.raw}' is read whole: the rename of '${fromAt(from)}' changes what is read`);
		}
	}
	for (const path of [...whole, ...held]) {
		for (const reading of readingsOf(path)) {
			const at = fieldsOf(path, reading);
			// Data moved within it changes it no more than its reads say; data moved in from elsewhere does.
			const to = isMoved(at) ? -1 : tos.findIndex((each, index) => isBelow(each, at) && !isAtOrBelow(froms[index]!, at));

			if (to >= 0) throw refused(path.raw, `'${path.raw}' stays where it is: the rename to '${toAt(to)}' would move data below it`);
		}
	}
	for (const path of deferred) {
		for (const reading of readingsOf(path)) {
			const at = fieldsOf(path, reading);
			const from = froms.findIndex(each => isBelow(each, at));
			const to = isMoved(at) ? -1 : tos.findIndex(each => isAtOrBelow(each, at));

			if (from >= 0) throw refused(path.raw, `The deferred clause at '${path.raw}' moves only whole: the rename of '${fromAt(from)}' reaches inside it`);
			if (to >= 0) throw refused(path.raw, `The deferred clause at '${path.raw}' stays where it is: the rename to '${toAt(to)}' would move data into it`);
		}
	}
}

/** The space of the elements of the array at `from` (and, renamed, at `to`): its paths read below them. */
export function elementSpace(mapping: Mapping, from: FieldPath, to: FieldPath, prefix: readonly string[]): Space {
	// The array may sit below a positional segment (`xs.$.items`): its whole paths are read as an update's.
	const translate = rootTranslate(mapping, 'update');

	return {
		read: (raw, base) => parsePath(raw, 'filter', { prefix: [...prefix, ...texts(base)], resolve: mapping.resolve }),
		rowsOf: path => [joinFieldPaths(from, path)],
		translate: (path) => {
			const moved = translate(joinFieldPaths(from, path));

			if (!moved) return undefined;
			if (!moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);

			return parsePath(moved.raw.slice(to.raw.length + 1), 'filter', { prefix, resolve: mapping.resolve });
		}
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
	const found = reads(expression);
	const gathered = mapping.reads;
	// Aggregation reads every segment of a path as a field name, digits included.
	const pathOf = (raw: string) => parsePath(raw, 'expression');

	gathered.unknowable ??= found.isByName ? 'An expression reads a field by a name it holds as data'
		: found.isRebound ? 'An expression rebinds a system variable'
			: found.paths.includes('') || found.through.some(({ base }) => base === '') ? 'An expression reads the row whole, or through an alias'
				: found.through.some(({ base }) => base === undefined) ? 'An expression reads below a value computed from the row'
					: found.isObjectWritten ? 'An expression writes an object, whose keys may name fields below no path it traces'
						: undefined;
	if (gathered.unknowable) return;

	for (const { path, value } of found.compared) relativeKeys(mapping, pathOf(path), value);
	for (const { base, below } of found.through) gathered.relative.push({ base: pathOf(base!), below: below === '' ? [] : below.split('.') });

	// What is read whole, less what is read for its shape alone (a size, a type), which is only named.
	const shapeOnly = [...found.shapeOnlyPaths];

	for (const path of found.paths) {
		const at = shapeOnly.indexOf(path);

		if (at >= 0) {
			shapeOnly.splice(at, 1);
			gathered.held.push(pathOf(path));
		} else {
			gathered.whole.push(pathOf(path));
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

/** `mapping`'s renames as a translation of paths from the root, a path renamed read in `grammar`, by the target schema or, `isSchemaRead` false, without. */
export function rootTranslate(mapping: Mapping, grammar: PathGrammar, isSchemaRead = true, check?: (raw: string) => void): Translate {
	const resolve = isSchemaRead ? mapping.resolve : undefined;

	return (path) => {
		const next = renamed(path, mapping.renames);

		if (next === undefined || next === path.raw) return undefined;
		check?.(next);

		return parsePath(next, grammar, { resolve });
	};
}

function split(raw: string): string[] {
	return raw === '' ? [] : raw.split('.');
}

/** The segments of `path` a schema reads by: its positional ones left out. */
export function texts(path: FieldPath): string[] {
	return path.segments.filter(segment => !isPositionalSegment(segment)).map(segment => segment.text);
}
