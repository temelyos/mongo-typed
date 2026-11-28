/**
 * What every grammar's part of `mapPaths` shares: the map at work, the translation of paths from a filter's own root,
 * and the reads a move must not leave behind.
 */
import type { ExpressionNode } from '../../expression/nodes.js';
import type { TreeOptions } from '../../shared/raw.js';
import type { Translate } from '../expressions.js';

import { ClauseError, isClauseError } from '../../errors.js';
import { assertReferenceLength } from '../../expression/parse.js';
import { reads } from '../../expression/reads.js';
import { FieldPath, joinFieldPaths, parsePath, PathGrammar, SegmentResolver } from '../../path.js';
import { isPathUnder, isPlainObject } from '../../shared/objects.js';
import { isPositionalSegment } from '../../shared/segments.js';

/** What a path a `mapPaths` map is given is. Every path it is given is a path from the root. */
export interface PathSite {
	/**
	 * `field` a filter's field (an element filter's, a deferred clause's key, a projection's), `entry` an update's path,
	 * `renameTarget` a `$rename`'s target, `reference` a path an expression reads (`'$path'`, `'$$ROOT.path'`) or one
	 * inside a value the tree holds, `arrayFilter` an array filter's field, written as the list it filters
	 * (`lines.$[l].qty` for `l.qty`).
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
	/**
	 * Each path inside a value the tree holds (a key of an object it compares or stores): offered to the map, which may
	 * move it only with its base.
	 */
	readonly offered: { readonly base: string, readonly below: string }[],
	/** Why no move can be followed, where the tree reads what only plain references would let a move rewrite. */
	unfollowable?: string,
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
	/** `raw`, a path of the space, read below `base`. */
	read(raw: string, base: FieldPath): FieldPath,
	/** A path of the space as the paths of the row it names: one, or for an array filter's field, one per list it filters. */
	readonly rowsOf: (path: FieldPath) => readonly string[],
	readonly translate: Translate
}

/** The map's answer for `path`, a path from the root it may never have met in the tree: the new path, or `undefined`. */
function ask(mapping: Mapping, path: string): string | undefined {
	let parsed: FieldPath;

	// A key no path spells (an empty one, one of a `$`) names no field a map moves.
	try {
		parsed = parsePath(path, 'update', { resolve: mapping.resolve });
	} catch (error) {
		if (isClauseError(error)) return undefined;
		throw error;
	}

	const answer = mapping.map(parsed, { role: 'reference' });

	return answer === undefined ? undefined : typeof answer === 'string' ? answer : answer.raw;
}

/**
 * Refuses the map's moves where a read it can't rewrite would be left behind: any move, where the tree reads what only
 * a plain reference lets it rewrite; a key of a value the tree holds moved apart from its base (the map is offered
 * each); a path below one read whole moved out of its place below it.
 */
export function assertFollowed(mapping: Mapping): void {
	const { offered, unfollowable, whole } = mapping.reads;
	const { moved } = mapping;

	if (moved.length > 0 && unfollowable) throw refused(moved[0]!.from, `${unfollowable}: mapPaths follows plain references alone, so it moves nothing here`);

	const placeOf = (path: string) => moved.find(({ from }) => from === path)?.to ?? path;
	const offers = new Map<string, string>();

	for (const { base, below } of offered) {
		const path = joined(base, below);
		const expected = joined(placeOf(base), below);
		const at = ask(mapping, path) ?? (placeOf(base) === base ? path : expected);

		if (at !== expected) throw refused(path, `'${path}' sits inside a value the tree holds, whose keys a move can't rewrite: it may move only with '${base}'`);
		offers.set(path, expected);
	}

	for (const path of [...whole, ...offers.keys()]) {
		const to = offers.get(path) ?? placeOf(path);
		const broken = moved.find(({ from, to: next }) => isPathUnder(path, from) && next !== `${to}${from.slice(path.length)}`);

		if (broken) throw refused(broken.from, `'${path}' is read whole: moving '${broken.from}' out of its place below it changes what is read`);
	}
}

/** The children of an expression node. */
function childrenOf(node: ExpressionNode): ExpressionNode[] {
	switch (node.kind) {
		case 'array': return [...node.items];
		case 'document': return node.entries.map(({ value }) => value);
		case 'operator': {
			if (node.form === 'literal') return [];
			if (node.form !== 'named') return [...node.args];

			const args = Object.values(node.args as Record<string, { kind: string } | undefined>);

			return args.flatMap((arg): ExpressionNode[] => {
				if (!arg || arg.kind === 'literal') return [];
				if (arg.kind === 'vars') return (arg as unknown as { vars: { value: ExpressionNode }[] }).vars.map(({ value }) => value);
				if (arg.kind === 'branches') return (arg as unknown as { branches: { args: { case: ExpressionNode, then: ExpressionNode } }[] }).branches.flatMap(({ args: each }) => [each.case, each.then]);

				return [arg as ExpressionNode];
			});
		}
		default: return [];
	}
}

/** The space of the elements of the array at `from` (and, moved, at `to`): its paths read below them. */
export function elementSpace(mapping: Mapping, from: FieldPath, to: FieldPath, prefix: readonly string[]): Space {
	// The array may sit below a positional segment (`xs.$.items`): its whole paths are read as an update's.
	const translate = rootTranslate(mapping, 'field', 'update');

	return {
		read: (raw, base) => parsePath(raw, 'filter', { prefix: [...prefix, ...texts(base)], resolve: mapping.resolve }),
		rowsOf: path => [joinFieldPaths(from, path).raw],
		translate: (path) => {
			const moved = translate(joinFieldPaths(from, path));

			if (!moved) return undefined;
			if (!moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);

			return parsePath(moved.raw.slice(to.raw.length + 1), 'filter', { prefix, resolve: mapping.resolve });
		}
	};
}

/**
 * What `expression` reads, gathered into `mapping`'s reads. Plain references (`'$a'`, `'$$ROOT.a'`, `'$$CURRENT.a'`)
 * are rewritten; anything else a move would have to follow leaves the tree unfollowable, so any move is refused: a
 * variable the expression binds read, the row read whole, a system variable rebound, a read by name, an object written
 * (whose keys may name fields: which base they lie below, only a plain reference could say).
 */
export function gatherReads(expression: ExpressionNode, mapping: Mapping): void {
	const found = reads(expression);
	const gathered = mapping.reads;

	gathered.unfollowable ??= found.isByName ? 'An expression reads a field by a name it holds as data'
		: found.isRebound ? 'An expression rebinds a system variable'
			: found.paths.includes('') ? 'An expression reads the row whole'
				: found.through.length > 0 ? `An expression reads its own variable $$${found.through[0]!.variable}`
					: holdsObject(expression) ? 'An expression writes an object, whose keys may name fields'
						: undefined;

	// What is read whole, less what is read for its shape alone (a size, a type).
	const shapeOnly = [...found.shapeOnlyPaths];

	for (const path of found.paths) {
		const at = shapeOnly.indexOf(path);

		if (at >= 0) shapeOnly.splice(at, 1);
		else if (path !== '') gathered.whole.push(path);
	}
}

/** Whether `expression` writes an object anywhere. */
function holdsObject(expression: ExpressionNode): boolean {
	const stack = [expression];

	while (stack.length > 0) {
		const node = stack.pop()!;

		if (isObjectLiteral(node)) return true;
		stack.push(...childrenOf(node));
	}

	return false;
}

function holdsPlainObject(value: unknown): boolean {
	return isPlainObject(value) || (Array.isArray(value) && value.some(holdsPlainObject));
}

/** Whether `node` writes an object: an expression document, or a constant holding one. */
function isObjectLiteral(node: ExpressionNode): boolean {
	if (node.kind === 'document') return true;
	if (node.kind === 'value' || (node.kind === 'operator' && node.form === 'literal')) return holdsPlainObject((node as { value: unknown }).value);

	return node.kind === 'array' && node.items.some(isObjectLiteral);
}

function joined(base: string, below: string): string {
	return base === '' ? below : `${base}.${below}`;
}

/** The key paths inside `value`, below it: each key of an object, at any depth, through lists (their indexes left out). */
function keyPaths(value: unknown, at = '', found = new Set<string>()): Set<string> {
	if (Array.isArray(value)) {
		for (const item of value) keyPaths(item, at, found);
	} else if (isPlainObject(value)) {
		for (const [key, item] of Object.entries(value)) {
			// A DBRef's `$ref` and `$id` are no fields.
			if (key.startsWith('$')) continue;

			const path = at === '' ? key : `${at}.${key}`;

			found.add(path);
			keyPaths(item, path, found);
		}
	}

	return found;
}

/**
 * Offers the map each key path inside `value`, a value the tree holds at `base`: it may move one only with `base`. A
 * dotted key (`{ 'a.b': 1 }`) is offered as the path it spells, so a move of its prefix is refused too.
 */
export function offerKeys(mapping: Mapping, base: string, value: unknown): void {
	for (const below of keyPaths(value)) mapping.reads.offered.push({ base, below });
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
