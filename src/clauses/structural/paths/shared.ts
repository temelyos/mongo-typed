/**
 * What every grammar's part of `mapPaths` shares: the map at work, the translation of paths from a filter's own root,
 * and the reads a move must not leave behind.
 */
import type { ExpressionNode, VariableNode } from '../../expression/nodes.js';
import type { TreeOptions } from '../../shared/raw.js';
import type { Translate, VariableTranslate } from '../expressions.js';

import { ClauseError } from '../../errors.js';
import { assertReferenceLength } from '../../expression/parse.js';
import { reads } from '../../expression/reads.js';
import { serializeExpression } from '../../expression/serialize.js';
import { FieldPath, joinFieldPaths, parsePath, PathGrammar, SegmentResolver } from '../../path.js';
import { isPathUnder, isPlainObject } from '../../shared/objects.js';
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
	/**
	 * The stored paths a value computed from the row derives from, where a variable standing for it is read below
	 * (`$$e.k` with `e` an `$arrayElemAt` of `$items`): a move at or below one is refused.
	 */
	readonly computed: { readonly bases: readonly string[], readonly below: string }[],
	/** A field read by name only (`$where`, `$jsonSchema`, `$getField` and its kin, a script). */
	isByName: boolean,
	/** The row read whole (`$$ROOT`, `$$CURRENT`, or an alias of either, bare), or a system variable rebound. */
	isWholeRow: boolean,
	/**
	 * Each path below a base no rewrite reaches (a key of an object value the tree holds, a `$sortArray`'s `sortBy`):
	 * offered to the map, which must move it with its base or not at all.
	 */
	readonly offered: { readonly base: string, readonly below: string }[],
	/** Each read below a variable bound to a stored path, by its node: followed, or refused where a move takes it out of its base. */
	readonly variables: Map<VariableNode, { readonly base: string, readonly below: string }>,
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
	/** A path of the space as a path of the row, where there is one (an array filter's fields name many). */
	readonly rowOf?: (path: FieldPath) => FieldPath,
	readonly translate: Translate
}

/**
 * Refuses the map's moves where a read it can't rewrite would be left behind: a read by name only, whatever moves; the
 * row read whole, or a value computed from it read below a variable, where anything moves; a read below a variable
 * bound to a path the map doesn't move it with (the map is offered each such path); a path below one read whole moved
 * out of its place below it.
 */
export function assertFollowed(mapping: Mapping): void {
	const { computed, isByName, isWholeRow, offered, whole } = mapping.reads;
	const { moved } = mapping;

	if (isByName) throw refused('', 'The clause reads a field by name only ($where, $jsonSchema, $getField and its kin, a script): mapPaths can\'t follow it');
	if (moved.length > 0 && isWholeRow) throw refused('', 'An expression reads the row whole ($$ROOT, $$CURRENT, an alias of either, or either rebound): a move would change what it reads');

	// A value computed from the row, read below: neither the paths it derives from, nor what lies below them, may move.
	for (const { bases, below } of computed) {
		for (const base of bases) {
			const derived = moved.find(({ from }) => base === '' || base === from || isPathUnder(base, from)) ?? [base, joined(base, below)].find(path => path !== '' && ask(mapping, path) !== undefined && ask(mapping, path) !== path);

			if (derived !== undefined) throw refused(typeof derived === 'string' ? derived : derived.from, `An expression reads below a value computed from '${base || 'the row'}': a move there can't be followed`);
		}
	}

	const placeOf = (path: string) => moved.find(({ from }) => from === path)?.to ?? path;
	const offers = new Map<string, string>();

	for (const { base, below } of offered) {
		const path = joined(base, below);
		const to = base === '' ? '' : placeOf(base);
		const expected = joined(to, below);
		const answer = ask(mapping, path);
		const at = answer ?? (to === base ? path : expected);

		if (at !== expected) throw refused(path, `'${path}' sits inside a value the tree holds, whose keys a move can't rewrite: it may move only with '${base || 'the row'}'`);
		offers.set(path, expected);
	}

	for (const path of [...whole, ...offers.keys()]) {
		if (path === '') continue;

		const to = offers.get(path) ?? placeOf(path);
		const broken = moved.find(({ from, to: next }) => isPathUnder(path, from) && next !== `${to}${from.slice(path.length)}`);

		if (broken) throw refused(broken.from, `'${path}' is read whole: moving '${broken.from}' out of its place below it changes what is read`);
	}
}

/** The space of the elements of the array at `from` (and, moved, at `to`): its paths read below them. */
export function elementSpace(mapping: Mapping, from: FieldPath, to: FieldPath, prefix: readonly string[]): Space {
	// The array may sit below a positional segment (`xs.$.items`): its whole paths are read as an update's.
	const translate = rootTranslate(mapping, 'field', 'update');

	return {
		read: (raw, base) => parsePath(raw, 'filter', { prefix: [...prefix, ...texts(base)], resolve: mapping.resolve }),
		rowOf: path => joinFieldPaths(from, path),
		translate: (path) => {
			const moved = translate(joinFieldPaths(from, path));

			if (!moved) return undefined;
			if (!moved.raw.startsWith(`${to.raw}.`)) throw refused(moved.raw, `'${moved.raw}' leaves '${to.raw}', whose elements the clause reads`);

			return parsePath(moved.raw.slice(to.raw.length + 1), 'filter', { prefix, resolve: mapping.resolve });
		}
	};
}

/** What the map answers for `path`, a path from the root it may never have met in the tree: the new path, or `undefined`. */
function ask(mapping: Mapping, path: string): string | undefined {
	const answer = mapping.map(parsePath(path, 'update', { resolve: mapping.resolve }), { role: 'reference' });

	return answer === undefined ? undefined : typeof answer === 'string' ? answer : answer.raw;
}

/** The constants an expression compares with a path it reads (`$eq: ['$doc', { a: 1 }]`): each path, each value. */
function comparedConstants(node: ExpressionNode): { path: string, value: unknown }[] {
	const found: { path: string, value: unknown }[] = [];
	const stack: unknown[] = [node];

	while (stack.length > 0) {
		const each = stack.pop() as { args?: unknown, form?: string, kind?: string, op?: string } | null;

		if (each === null || typeof each !== 'object') continue;
		if (Array.isArray(each)) {
			stack.push(...each);
			continue;
		}
		if (each.kind === 'value' || each.kind === 'literal' || each.form === 'literal') continue;
		if (each.kind === 'operator' && Array.isArray(each.args)) {
			const args = each.args as ExpressionNode[];
			const paths = args.flatMap(arg => (arg.kind === 'fieldRef' ? [arg.path.raw] : arg.kind === 'variable' && (arg.name === 'ROOT' || arg.name === 'CURRENT') && arg.path ? [arg.path.raw] : []));
			// An object or a list written in place is a constant where it reads nothing.
			const constants = args.flatMap(arg => (arg.kind === 'value' ? [arg.value] : arg.kind === 'operator' && arg.op === '$literal' && arg.form === 'literal' ? [arg.value] : (arg.kind === 'document' || arg.kind === 'array') && isConstant(arg) ? [serializeExpression(arg)] : []));

			for (const path of paths) for (const value of constants) found.push({ path, value });
		}
		stack.push(...Object.values(each));
	}

	return found;
}

/** Whether `node` reads nothing of the row, nor of a variable. */
function isConstant(node: ExpressionNode): boolean {
	const found = reads(node);

	return found.paths.length === 0 && found.through.length === 0 && !found.isUncheckable;
}

/** What `expression` reads, gathered into `mapping`'s reads: its `reads()`, and the keys of the constants it compares with a path. */
export function gatherReads(expression: ExpressionNode, mapping: Mapping): void {
	const found = reads(expression);
	const gathered = mapping.reads;

	if (found.isByName) gathered.isByName = true;
	if (found.isRebound || found.paths.includes('')) gathered.isWholeRow = true;

	for (const read of found.through) {
		if ('bases' in read) gathered.computed.push({ bases: read.bases, below: read.below });
		else if (read.node) gathered.variables.set(read.node, { base: read.base, below: read.below });
		else gathered.offered.push({ base: read.base, below: read.below });
	}

	// What is read whole, less what is read for less than its fields (a size, a list read element by element).
	const partial = [...found.partialPaths];

	for (const path of found.paths) {
		const at = partial.indexOf(path);

		if (at >= 0) partial.splice(at, 1);
		else if (path !== '') gathered.whole.push(path);
	}

	for (const { path, value } of comparedConstants(expression)) offerKeys(mapping, path, value);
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

/** Offers the map each key path inside `value`, a value the tree holds at `base`: it may move one only with `base`. */
export function offerKeys(mapping: Mapping, base: string, value: unknown): void {
	for (const below of keyPaths(value)) mapping.reads.offered.push({ base, below });
}

/**
 * `mapping`'s map for the reads below a variable bound to a stored path (`$$this.sku` over `$items`, `$$r.a` with `r`
 * bound to `$$ROOT`): the map is asked for the path read and for its base; the read follows, its path below the
 * base's new place, or is refused where the move takes it out of its base.
 */
export function variableTranslate(mapping: Mapping): VariableTranslate {
	return (node) => {
		const read = mapping.reads.variables.get(node);

		if (!read) return undefined;

		const { base, below } = read;
		const path = joined(base, below);
		const to = base === '' ? '' : ask(mapping, base) ?? base;
		const next = ask(mapping, path) ?? joined(to, below);

		if (to !== '' && !next.startsWith(`${to}.`)) throw refused(path, `'${path}' is read through a variable over '${base}': the move takes it out of '${to}'`);

		const rest = to === '' ? next : next.slice(to.length + 1);

		if (next !== path) mapping.moved.push({ from: path, to: next });
		if (rest === below) return undefined;

		const moved = parsePath(rest, 'expression');

		assertReferenceLength(moved, path);

		return { kind: 'variable', name: node.name, path: moved, raw: `$$${node.name}.${rest}` };
	};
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
