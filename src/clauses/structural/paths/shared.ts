/**
 * What every grammar's part of `mapPaths` shares: the map at work, the translation of paths from a filter's own root,
 * and the reads a move must not leave behind.
 */
import type { ExpressionNode } from '../../expression/nodes.js';
import type { TreeOptions } from '../../shared/raw.js';
import type { Translate } from '../expressions.js';

import { ClauseError } from '../../errors.js';
import { assertReferenceLength } from '../../expression/parse.js';
import { reads } from '../../expression/reads.js';
import { FieldPath, joinFieldPaths, parsePath, PathGrammar, SegmentResolver } from '../../path.js';
import { isPathUnder } from '../../shared/objects.js';
import { isPositionalSegment } from '../../shared/segments.js';

/** What a path a `mapPaths` map is given is. Every path it is given is a path from the root. */
export interface PathSite {
	/**
	 * `field` a filter's field (an element filter's, a deferred clause's key, a projection's), `entry` an update's path,
	 * `renameTarget` a `$rename`'s target, `reference` a path an expression reads (`'$path'`, `'$$ROOT.path'`, one read
	 * through a variable), `arrayFilter` an array filter's field, written as the list it filters (`lines.$[l].qty` for
	 * `l.qty`).
	 */
	readonly role: 'arrayFilter' | 'entry' | 'field' | 'reference' | 'renameTarget'
}

/** What a map returns: a path, written or parsed, or `undefined` to keep the one given. */
export type PathMap = (path: FieldPath, site: PathSite) => FieldPath | string | undefined;

/** How `mapPaths` reads a path a map returns as a string: `resolve`, another schema's, for a move into it. */
export interface MapPathsOptions {
	readonly resolve?: SegmentResolver
}

/** What the tree reads that no rewrite of its paths reaches, gathered as the map walks it. */
export interface Reads {
	/** A field read by name only (`$where`, `$jsonSchema`, `$getField` and its kin, a script). */
	isByName: boolean,
	/** A variable standing for a value computed from the row, read below. */
	isUnknownBase: boolean,
	/** The row read whole (`$$ROOT`, `$$CURRENT`, or an alias of either, bare), or a system variable rebound. */
	isWholeRow: boolean,
	/** Each read below a variable bound to a stored path (`''` the row's): offered to the map, which must move it with its base. */
	readonly through: { readonly base: string, readonly below: string }[],
	/** Each path read whole (a reference, an object compared whole): a move below one must keep its place below it. */
	readonly whole: string[]
}

/** A map at work: the schema new paths are read by, the paths it moved, and what the tree reads that no rewrite reaches. */
export interface Mapping {
	readonly map: PathMap,
	/** Each path moved, from where to where, both from the root. */
	readonly moved: { readonly from: string, readonly to: string }[],
	readonly options: TreeOptions,
	readonly reads: Reads,
	readonly resolve: SegmentResolver | undefined
}

/** The paths of one filter, from its own root: the row's, an array filter's identifier, a `$pull`'s element. */
export interface Space {
	/** Whether the space's root is the row's: its paths are paths of the row. */
	readonly isRow: boolean,
	/** `raw`, a path of the space, read below `base`. */
	read(raw: string, base: FieldPath): FieldPath,
	readonly translate: Translate
}

/**
 * Refuses the map's moves where a read it can't rewrite would be left behind: a read by name only, whatever moves; the
 * row read whole, or a value computed from it read below a variable, where anything moves; a read below a variable
 * bound to a path the map doesn't move it with (the map is offered each such path); a path below one read whole moved
 * out of its place below it.
 */
export function assertFollowed(mapping: Mapping): void {
	const { isByName, isUnknownBase, isWholeRow, through, whole } = mapping.reads;
	const { moved } = mapping;

	if (isByName) throw refused('', 'The clause reads a field by name only ($where, $jsonSchema, $getField and its kin, a script): mapPaths can\'t follow it');
	if (moved.length > 0 && isWholeRow) throw refused('', 'An expression reads the row whole ($$ROOT, $$CURRENT, an alias of either, or either rebound): a move would change what it reads');
	if (moved.length > 0 && isUnknownBase) throw refused('', 'An expression reads below a variable standing for a value computed from the row: a move can\'t follow it');

	const placeOf = (path: string) => moved.find(({ from }) => from === path)?.to ?? path;
	const offered = new Map<string, string>();

	for (const { base, below } of through) {
		const path = base === '' ? below : `${base}.${below}`;
		const to = base === '' ? '' : placeOf(base);
		const expected = to === '' ? below : `${to}.${below}`;
		const answer = mapping.map(parsePath(path, 'update', { resolve: mapping.resolve }), { role: 'reference' });
		const at = answer === undefined ? (to === base ? path : expected) : typeof answer === 'string' ? answer : answer.raw;

		if (at !== expected) throw refused(path, `An expression reads '${path}' through a variable, which a move can't rewrite: it may move only with '${base || 'the row'}'`);
		offered.set(path, expected);
	}

	for (const path of [...whole, ...offered.keys()]) {
		if (path === '') continue;

		const to = offered.get(path) ?? placeOf(path);
		const broken = moved.find(({ from, to: next }) => isPathUnder(path, from) && next !== `${to}${from.slice(path.length)}`);

		if (broken) throw refused(broken.from, `'${path}' is read whole: moving '${broken.from}' out of its place below it changes what is read`);
	}
}

/** The space of the elements of the array at `from` (and, moved, at `to`): its paths read below them. */
export function elementSpace(mapping: Mapping, from: FieldPath, to: FieldPath, prefix: readonly string[]): Space {
	// The array may sit below a positional segment (`xs.$.items`): its whole paths are read as an update's.
	const translate = rootTranslate(mapping, 'field', 'update');

	return {
		isRow: false,
		read: (raw, base) => parsePath(raw, 'filter', { prefix: [...prefix, ...texts(base)], resolve: mapping.resolve }),
		translate: (path) => {
			const moved = translate(joinFieldPaths(from, path));

			if (!moved) return undefined;
			if (!moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);

			return parsePath(moved.raw.slice(to.raw.length + 1), 'filter', { prefix, resolve: mapping.resolve });
		}
	};
}

/** What `expression` reads, gathered into `mapping`'s reads. */
export function gatherReads(expression: ExpressionNode, mapping: Mapping): void {
	const found = reads(expression);
	const gathered = mapping.reads;

	if (found.byName) gathered.isByName = true;
	if (found.rebound || found.paths.includes('')) gathered.isWholeRow = true;

	for (const { base, below } of found.through) {
		if (base === undefined) gathered.isUnknownBase = true;
		else gathered.through.push({ base, below });
	}

	gathered.whole.push(...found.paths.filter(path => path !== ''));
}

/** `mapping`'s map for the paths an expression reads: each from the root, read in the expression grammar, held to its length. */
export function referenceTranslate(mapping: Mapping): Translate {
	const translate = rootTranslate(mapping, 'reference', 'expression');

	return (path) => {
		const moved = translate(path);

		if (moved) assertReferenceLength(moved, moved.raw);

		return moved;
	};
}

export function refused(path: string, detail: string): ClauseError {
	return new ClauseError('TransformRefused', path, detail);
}

/** `mapping`'s map as a translation of paths from the root, a string it returns read in `grammar`, by the tree's schema or, `isSchemaRead` false, without. */
export function rootTranslate(mapping: Mapping, role: PathSite['role'], grammar: PathGrammar, isSchemaRead = true, check?: (raw: string) => void): Translate {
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

/** The segments of `path` a schema reads by: its positional ones left out. */
export function texts(path: FieldPath): string[] {
	return path.segments.filter(segment => !isPositionalSegment(segment)).map(segment => segment.text);
}
