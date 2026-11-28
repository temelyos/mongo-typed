/**
 * What every grammar's part of `mapPaths` shares: the renames at work, the translation of paths from a filter's own
 * root, and the reads a rename must not leave behind.
 */
import type { ExpressionNode } from '../../expression/nodes.js';
import type { TreeOptions } from '../../shared/raw.js';
import type { Translate } from '../expressions.js';

import { ClauseError } from '../../errors.js';
import { assertReferenceLength } from '../../expression/parse.js';
import { reads } from '../../expression/reads.js';
import { serializeExpression } from '../../expression/serialize.js';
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

/** What the tree reads that no rewrite of its paths reaches, gathered as the renames walk it. */
export interface Reads {
	/** Paths read from the row by a name no rewrite reaches (a `$getField` of a plain name, with no input). */
	readonly fixed: string[],
	/**
	 * Reads relative to a base the rewrite does reach: below a variable standing for a path (`$$this.sku` over
	 * `$lines`), the keys of a value compared or stored at a path, a `$getField` of an input.
	 */
	readonly relative: { readonly base: string, readonly below: string }[],
	/** Why no rename can be followed, where the tree reads what no path traces. */
	unknowable?: string,
	/** Each path read whole (a reference, an object compared whole): a rename below one changes what is read. */
	readonly whole: string[]
}

/** The renames at work: the schema renamed paths are read by, and what the tree reads that no rewrite reaches. */
export interface Mapping {
	readonly options: TreeOptions,
	readonly reads: Reads,
	readonly renames: readonly PathRename[],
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

const comparisons: ReadonlySet<string> = new Set(['$cmp', '$eq', '$gt', '$gte', '$lt', '$lte', '$ne']);

/** Refuses `renames` where two overlap (one `from` at or below another, a path two places to go) or one moves a field to the row itself. */
export function assertRenames(renames: readonly PathRename[]): void {
	for (const [index, { from, to }] of renames.entries()) {
		if (to === '' && from !== '') throw refused(from, `The rename of '${from}' names no path to move it to`);
		if (fieldOf(from) !== from || fieldOf(to) !== to) throw refused(from, `The rename of '${from}' to '${to}' names a positional segment: renames name fields alone`);

		const other = renames.slice(index + 1).find(each => overlaps(each.from, from));

		if (other) throw refused(from, `The renames of '${from || 'the row'}' and '${other.from || 'the row'}' overlap: one lies at or below the other`);
	}
}

/**
 * Refuses the renames where a read no rewrite reaches would be left behind: any rename, where the tree reads what no
 * path traces; one moving part of what a relative read reaches but not its base; one at, above or below a path read
 * from the row by name; one strictly below a path read whole.
 */
export function assertFollowed(mapping: Mapping): void {
	const { fixed, relative, unknowable, whole } = mapping.reads;
	const froms = mapping.renames.map(({ from }) => from);

	if (froms.length === 0) return;
	if (unknowable) throw refused('', `${unknowable}: no rename can be followed`);

	for (const { base, below } of relative) {
		const path = joined(base, below);
		const from = froms.find(each => isBelow(base, each) && overlaps(each, path));

		if (from !== undefined) throw refused(path, `The rename of '${from}' moves part of '${path}', read relative to '${base}', but not '${base}' itself`);
	}
	for (const path of fixed) {
		const from = froms.find(each => overlaps(each, path));

		if (from !== undefined) throw refused(path, `'${path}' is read from the row by name, which no rename rewrites: the rename of '${from || 'the row'}' would move it`);
	}
	for (const path of whole) {
		const from = froms.find(each => isBelow(path, each));

		if (from !== undefined) throw refused(from, `'${path}' is read whole: the rename of '${from}' changes what is read`);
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

/** Each object an expression writes and compares directly with a plain reference (`$eq: ['$a', { b: 1 }]`): the node, the path, the value. */
function comparedObjects(expression: ExpressionNode): { node: ExpressionNode, path: string, value: unknown }[] {
	const found: { node: ExpressionNode, path: string, value: unknown }[] = [];
	const stack = [expression];
	const pathOf = (arg: ExpressionNode) => (arg.kind === 'fieldRef' ? arg.path.raw : arg.kind === 'variable' && (arg.name === 'ROOT' || arg.name === 'CURRENT') && arg.path ? arg.path.raw : undefined);

	while (stack.length > 0) {
		const node = stack.pop()!;

		if (node.kind === 'operator' && node.form === 'list' && node.args.length === 2 && comparisons.has(node.op)) {
			for (const [ref, other] of [[node.args[0]!, node.args[1]!], [node.args[1]!, node.args[0]!]] as const) {
				const path = pathOf(ref);
				const read = reads(other);

				if (path === undefined || !isObjectLiteral(other) || read.paths.length > 0 || read.through.length > 0) continue;
				found.push({ node: other, path, value: other.kind === 'value' || (other.kind === 'operator' && other.form === 'literal') ? (other as { value: unknown }).value : serializeExpression(other) });
			}
		}
		stack.push(...childrenOf(node));
	}

	return found;
}

/** The space of the elements of the array at `from` (and, renamed, at `to`): its paths read below them. */
export function elementSpace(mapping: Mapping, from: FieldPath, to: FieldPath, prefix: readonly string[]): Space {
	// The array may sit below a positional segment (`xs.$.items`): its whole paths are read as an update's.
	const translate = rootTranslate(mapping, 'update');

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

/** The field a path names, its positional segments (`$`, `$[]`, `$[e]`) left out: what renames compare by. */
function fieldOf(raw: string): string {
	return raw === '' ? '' : raw.split('.').filter(segment => !/^\$(\[[^\]]*\])?$/.test(segment)).join('.');
}

/**
 * What `expression` reads, gathered into `mapping`'s reads. Plain references (`'$a'`, `'$$ROOT.a'`, `'$$CURRENT.a'`)
 * are rewritten; reads below a variable standing for a path, a `$getField` of an input, and the keys of an object
 * compared directly with a plain reference are relative to a base the rewrite reaches; a `$getField` of the row reads a
 * fixed path. What no path traces leaves the tree unknowable, so any rename is refused: the row read whole or through
 * an alias, a system variable rebound, a variable standing for a computed value, a read by a name no path traces, an
 * object written anywhere else.
 */
export function gatherReads(expression: ExpressionNode, mapping: Mapping): void {
	const found = reads(expression);
	const gathered = mapping.reads;
	const compared = new Set<ExpressionNode>();

	for (const { node, path, value } of comparedObjects(expression)) {
		compared.add(node);
		relativeKeys(mapping, path, value);
	}
	for (const { base, below } of found.through) {
		if (base !== undefined && base !== '') gathered.relative.push({ base, below });
	}
	for (const { base, name } of found.named) {
		if (base === '') gathered.fixed.push(name);
		else if (base !== undefined) gathered.relative.push({ base, below: name });
	}

	gathered.unknowable ??= found.isNameUntraced ? 'An expression reads a field by a name no path traces'
		: found.isRebound ? 'An expression rebinds a system variable'
			: found.paths.includes('') || found.through.some(({ base }) => base === '') ? 'An expression reads the row whole, or through an alias'
				: found.through.some(({ base }) => base === undefined) || found.named.some(({ base }) => base === undefined) ? 'An expression reads below a value computed from the row'
					: holdsObject(expression, compared) ? 'An expression writes an object, whose keys may name fields below no path it traces'
						: undefined;

	// What is read whole, less what is read for its shape alone (a size, a type).
	const shapeOnly = [...found.shapeOnlyPaths];

	for (const path of found.paths) {
		const at = shapeOnly.indexOf(path);

		if (at >= 0) shapeOnly.splice(at, 1);
		else if (path !== '') gathered.whole.push(path);
	}
}

/** Whether `expression` writes an object anywhere but where `compared` holds it. */
function holdsObject(expression: ExpressionNode, compared: ReadonlySet<ExpressionNode>): boolean {
	const stack = [expression];

	while (stack.length > 0) {
		const node = stack.pop()!;

		if (compared.has(node)) continue;
		if (isObjectLiteral(node)) return true;
		stack.push(...childrenOf(node));
	}

	return false;
}

function holdsPlainObject(value: unknown): boolean {
	return isPlainObject(value) || (Array.isArray(value) && value.some(holdsPlainObject));
}

/** Whether field `path` lies strictly below `base` (`''` the row's), positional segments aside. */
function isBelow(base: string, path: string): boolean {
	const [above, below] = [fieldOf(base), fieldOf(path)];

	return above === '' ? below !== '' : below.startsWith(`${above}.`);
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

/** Whether one field path is the other, or lies below it. */
function overlaps(a: string, b: string): boolean {
	return fieldOf(a) === fieldOf(b) || isBelow(a, b) || isBelow(b, a);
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

/**
 * Each key path inside `value`, a value the tree compares or stores at `base`, as a read relative to `base`: no
 * rewrite reaches inside a value. A dotted key (`{ 'a.b': 1 }`) is read as the path it spells.
 */
export function relativeKeys(mapping: Mapping, base: string, value: unknown): void {
	for (const below of keyPaths(value)) mapping.reads.relative.push({ base, below });
}

/**
 * `path` renamed: the rename whose `from` is at or above it, by field (positional segments aside, digits matched as
 * written), its `from` part written as `to`; `undefined` where none is. A rename reaching through a positional segment
 * (`xs.k` for `xs.$[e].k`) may rename only what lies below the last one; otherwise it is refused.
 */
function renamed(path: FieldPath, renames: readonly PathRename[]): string | undefined {
	const fields = path.segments.flatMap((segment, index) => (isPositionalSegment(segment) ? [] : [{ index, text: segment.text }]));

	for (const { from, to } of renames) {
		if (from === '') return joined(to, path.raw);

		const parts = from.split('.');

		if (parts.length > fields.length || parts.some((part, index) => fields[index]!.text !== part)) continue;

		const end = fields[parts.length - 1]!.index + 1;
		const head = path.segments.slice(0, end);
		const tail = path.segments.slice(end).map(({ text }) => text);

		if (head.length === parts.length) return [to, ...tail].join('.');

		// Through a positional segment, only what lies below the last one may be renamed: the list it names stays.
		const last = head.length - 1 - [...head].reverse().findIndex(isPositionalSegment);
		const kept = head.slice(0, last).filter(segment => !isPositionalSegment(segment)).length;
		const targets = to.split('.');

		if (targets.length <= kept || targets.slice(0, kept).some((target, index) => target !== parts[index])) throw refused(path.raw, `The rename of '${from}' to '${to}' reaches through a positional segment of '${path.raw}': it may rename only what lies below it`);

		return [...head.slice(0, last + 1).map(({ text }) => text), ...targets.slice(kept), ...tail].join('.');
	}

	return undefined;
}

/** `mapping`'s renames as a translation of paths from the root, a path renamed read in `grammar`, by the tree's schema or, `isSchemaRead` false, without. */
export function rootTranslate(mapping: Mapping, grammar: PathGrammar, isSchemaRead = true, check?: (raw: string) => void): Translate {
	const resolve = isSchemaRead ? mapping.resolve : undefined;

	return (path) => {
		const next = renamed(path, mapping.renames);

		if (next === undefined || next === path.raw) return undefined;
		check?.(next);

		return parsePath(next, grammar, { resolve });
	};
}

/** The segments of `path` a schema reads by: its positional ones left out. */
export function texts(path: FieldPath): string[] {
	return path.segments.filter(segment => !isPositionalSegment(segment)).map(segment => segment.text);
}
