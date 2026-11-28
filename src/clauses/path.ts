import { ClauseError } from './errors.js';
import { isUnsafeKey } from './unsafe-keys.js';

/** A dotted path as read, with the field it names. */
export interface FieldPath {
	/** The field it names: positions and indexes left out, record keys kept. Digits nothing told apart are left out here; see {@link fieldReadings}. */
	readonly field: string,
	/** Whether the schema it was read by declares every segment; `undefined` when read without one. */
	readonly isDeclared?: boolean,
	readonly raw: string,
	readonly segments: readonly Segment[]
}

/** The grammars a path is read in; each allows its own positional forms. */
export type PathGrammar = 'arrayFilter' | 'document' | 'expression' | 'filter' | 'projection' | 'update';

/** One segment of a dotted path, as read. */
export type Segment =
	/** `$[]` in an update path. */
	| { identifier: string, kind: 'filtered', text: string }
	/** Digits no schema tells apart: an array position or a record key. Both readings are kept. */
	| { index: number, kind: 'index', text: string }
	| { kind: 'all', text: '$[]' }
	/** `$[identifier]` in an update path. */
	| { kind: 'digits', text: string }
	| { kind: 'field', text: string }
	/** A record key, digits or not. */
	| { kind: 'key', text: string }
	/** `$` in an update path, or at the end of a projection path. */
	| { kind: 'positional', text: '$' };

/** What a schema says one segment is, below the segments before it. */
export interface SegmentReading {
	isDeclared: boolean,
	kind: 'digits' | 'field' | 'index' | 'key'
}

/** Reads one segment, `text`, after `prefix`, the segments before it (positional ones left out). */
export type SegmentResolver = (prefix: readonly string[], text: string) => SegmentReading;

/** How MongoDB spells an array filter's identifier. */
export const IdentifierPattern = /^[a-z][a-zA-Z0-9]*$/;

const digits = /^\d+$/;
const signed = /^-\d+$/;
const filtered = /^\$\[(.*)\]$/;

/** A segment of a document's key, which is never split on its dots. */
export function documentKeyPath(prefix: FieldPath | undefined, key: string, isIndex: boolean): FieldPath {
	if (isUnsafeKey(key)) throw new ClauseError('UnsafeKey', joinRaw(prefix?.raw, key), `A field may not be named '${key}'`);
	if (!isIndex && key.startsWith('$')) throw new ClauseError('OperatorSegment', joinRaw(prefix?.raw, key), `The dollar ($) prefixed field '${key}' in '${joinRaw(prefix?.raw, key)}' is not allowed`);

	const segment: Segment = isIndex ? { index: Number(key), kind: 'index', text: key } : { kind: 'field', text: key };
	const segments = [...(prefix?.segments ?? []), segment];

	return { field: fieldOfSegments(segments), raw: joinRaw(prefix?.raw, key), segments };
}

/** The field `segments` name: fields and keys, positions and indexes left out. */
export function fieldOfSegments(segments: readonly Segment[]): string {
	return segments.filter(segment => segment.kind === 'field' || segment.kind === 'key').map(segment => segment.text).join('.');
}

/**
 * Every field `path` may name: one reading while no segment is `digits`, otherwise each digits segment read both as a
 * position (left out) and as a key (kept). The first reading is {@link FieldPath.field}.
 */
export function fieldReadings(path: FieldPath): string[] {
	const ambiguous = path.segments.filter(segment => segment.kind === 'digits').length;

	if (ambiguous === 0) return [path.field];

	const readings = new Set<string>();
	const combinations = ambiguous > 4 ? [0, 2 ** ambiguous - 1] : [...Array(2 ** ambiguous).keys()];

	for (const mask of combinations) {
		let at = 0;
		const kept = path.segments.filter((segment) => {
			if (segment.kind !== 'digits') return segment.kind === 'field' || segment.kind === 'key';

			return ((mask >> at++) & 1) === 1;
		});

		readings.add(kept.map(segment => segment.text).join('.'));
	}

	return [...readings];
}

function isPositional(segment: Segment): boolean {
	return segment.kind === 'positional' || segment.kind === 'all' || segment.kind === 'filtered';
}

/** `path` read below `base`, as `$elemMatch` and `$pull` read their element paths. */
export function joinFieldPaths(base: FieldPath | undefined, path: FieldPath): FieldPath {
	if (!base || base.raw === '') return path;
	if (path.raw === '') return base;

	const segments = [...base.segments, ...path.segments];
	const isDeclared = base.isDeclared === undefined || path.isDeclared === undefined ? undefined : base.isDeclared && path.isDeclared;

	return withDeclared({ field: fieldOfSegments(segments), raw: `${base.raw}.${path.raw}`, segments }, isDeclared);
}

function joinRaw(prefix: string | undefined, key: string): string {
	return prefix ? `${prefix}.${key}` : key;
}

/**
 * `raw` read as a path of `grammar`. Refuses an empty segment, a `__proto__`, `constructor` or `prototype` segment, a
 * `$`-prefixed one other than the grammar's positional forms, and a signed or zero-led index. `resolve` reads each
 * segment by a schema; without one, digits stay `digits`. `prefix` is what the path is read below, e.g. an
 * `$elemMatch`'s array.
 */
export function parsePath(raw: string, grammar: PathGrammar, options: { prefix?: readonly string[], resolve?: SegmentResolver } = {}): FieldPath {
	const texts = raw.split('.');
	const segments: Segment[] = [];
	const read = [...(options.prefix ?? [])];
	let isDeclared: boolean | undefined = options.resolve ? true : undefined;

	for (const [index, text] of texts.entries()) {
		const segment = readSegment(raw, text, index + (options.prefix?.length ?? 0), index === texts.length - 1, grammar, read, options.resolve);

		if (segment.isDeclared === false) isDeclared = false;
		segments.push(segment.segment);
		if (!isPositional(segment.segment)) read.push(text);
	}

	return withDeclared({ field: fieldOfSegments(segments), raw, segments }, isDeclared);
}

/** A path built from `raw`, checked as {@link parsePath} reads it: what a transform uses to name a path it writes. */
export function path(raw: string, grammar: PathGrammar = 'filter'): FieldPath {
	return parsePath(raw, grammar);
}

function positionalSegment(raw: string, text: string, index: number, isLast: boolean, grammar: PathGrammar): Segment {
	const match = filtered.exec(text);
	const isPositionalForm = text === '$' || match !== null;

	if (isPositionalForm && index > 0) {
		if (grammar === 'update') {
			if (text === '$') return { kind: 'positional', text };
			if (match![1] === '') return { kind: 'all', text: '$[]' };

			const identifier = match![1]!;

			if (!IdentifierPattern.test(identifier)) {
				throw new ClauseError('InvalidIdentifier', raw, `The array filter identifier '${identifier}' in '${raw}' must be an alphanumeric string beginning with a lowercase letter`);
			}

			return { identifier, kind: 'filtered', text };
		}

		if (grammar === 'projection' && text === '$' && isLast) return { kind: 'positional', text };
		if (grammar === 'filter' || grammar === 'arrayFilter' || grammar === 'projection') {
			throw new ClauseError('PositionalInFilter', raw, `The positional segment '${text}' in '${raw}' is allowed only in an update path`);
		}
	}

	throw new ClauseError('OperatorSegment', raw, `The path '${raw}' has a segment '${text}' starting with '$'`);
}

function readSegment(raw: string, text: string, index: number, isLast: boolean, grammar: PathGrammar, prefix: readonly string[], resolve?: SegmentResolver): { isDeclared?: boolean, segment: Segment } {
	if (text === '') throw new ClauseError('EmptySegment', raw, `The path '${raw}' has an empty segment`);
	if (isUnsafeKey(text)) throw new ClauseError('UnsafeKey', raw, `The path '${raw}' names '${text}', which no field may be named`);

	if (text.startsWith('$')) return { segment: positionalSegment(raw, text, index, isLast, grammar) };

	const reading = resolve?.(prefix, text);

	// Aggregation reads every segment as a field name, digits included.
	if (grammar === 'expression') return { isDeclared: reading?.isDeclared, segment: { kind: reading?.kind === 'key' ? 'key' : 'field', text } };

	if (index > 0 && (digits.test(text) || signed.test(text))) {
		const kind = reading?.kind ?? (digits.test(text) ? 'digits' : 'index');
		const isMalformed = signed.test(text) || (text.length > 1 && text.startsWith('0'));

		if (isMalformed && kind !== 'key' && kind !== 'field') throw new ClauseError('MalformedIndex', raw, `The path '${raw}' has a malformed index '${text}'`);
		if (kind === 'index') return { isDeclared: reading?.isDeclared, segment: { index: Number(text), kind, text } };

		return { isDeclared: reading?.isDeclared, segment: { kind, text } };
	}

	const kind = reading?.kind === 'key' ? 'key' : 'field';

	return { isDeclared: reading?.isDeclared, segment: { kind, text } };
}

function withDeclared(path: FieldPath, isDeclared: boolean | undefined): FieldPath {
	return isDeclared === undefined ? path : { ...path, isDeclared };
}
