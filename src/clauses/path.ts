import { ClauseError } from './errors.js';
import { Digits, FilteredSegment, isPositionalSegment } from './shared/segments.js';
import { isUnsafeKey } from './unsafe-keys.js';

/** A dotted path as read, with the field it names. */
export interface FieldPath {
	/** The field it names: positions and indexes left out, record keys kept; digits nothing told apart are left out too. */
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
	/** `$[identifier]` in an update path. */
	| { readonly identifier: string, readonly kind: 'filtered', readonly text: string }
	/** An array position, as a schema reads it. */
	| { readonly index: number, readonly kind: 'index', readonly text: string }
	/** `$[]` in an update path. */
	| { readonly kind: 'all', readonly text: '$[]' }
	/** Digits no schema tells apart: an array position or a key. Both readings are kept. */
	| { readonly kind: 'digits', readonly text: string }
	| { readonly kind: 'field', readonly text: string }
	/** A record key, digits or not. */
	| { readonly kind: 'key', readonly text: string }
	/** `$` in an update path, or at the end of a projection path. */
	| { readonly kind: 'positional', readonly text: '$' }
	/**
	 * A key inside a value that no path can name: empty, `$`-prefixed, dotted, or `__proto__`, `constructor` or
	 * `prototype`. Only a value's path holds one (the queries' `expand`, a document's, a transform's sites); its `raw`
	 * spells the key as it is, so it reads back as no path, or another.
	 */
	| { readonly kind: 'valueKey', readonly text: string };

/** What a schema says one segment is, below the segments before it. */
export interface SegmentReading {
	readonly isDeclared: boolean,
	readonly kind: 'digits' | 'field' | 'index' | 'key'
}

/** Reads one segment, `text`, after `prefix`, the segments before it (positional ones left out). */
export type SegmentResolver = (prefix: readonly string[], text: string) => SegmentReading;

/** How MongoDB spells an array filter's identifier. */
export const IdentifierPattern = /^[a-z][a-zA-Z0-9]*$/;

/** The path of `segment` below `parent`. */
/** `parent` and one segment more; with `isDeclared`, whether a schema declares that segment, which a path keeps only while every one is. */
export function childPath(parent: FieldPath, segment: Segment, isDeclared?: boolean): FieldPath {
	const segments = [...parent.segments, segment];
	const declared = isDeclared === undefined ? parent.isDeclared : (parent.isDeclared ?? true) && isDeclared;

	return withDeclared({ field: fieldOfSegments(segments), raw: parent.segments.length > 0 ? `${parent.raw}.${segment.text}` : segment.text, segments }, declared);
}

function emptySegmentRefusal(raw: string, grammar: PathGrammar): string {
	if (grammar === 'update') return raw === '' ? 'An empty update path is not valid.' : `The update path '${raw}' contains an empty field name, which is not allowed.`;
	if (grammar === 'projection' && raw === '') return 'FieldPath cannot be constructed with empty string';

	return `The path '${raw}' has an empty segment`;
}

/** The field `segments` name: fields and keys (a value's keys among them), positions, indexes and unread digits left out. */
export function fieldOfSegments(segments: readonly Segment[]): string {
	return segments.filter(segment => segment.kind === 'field' || segment.kind === 'key' || segment.kind === 'valueKey').map(segment => segment.text).join('.');
}

/** `path` read below `base`, as `$elemMatch` and `$pull` read their element paths. */
export function joinFieldPaths(base: FieldPath | undefined, path: FieldPath): FieldPath {
	// The row's root has no segment; a field named '' has one, spelled ''.
	if (!base || base.segments.length === 0) return path;
	if (path.segments.length === 0) return base;

	const segments = [...base.segments, ...path.segments];
	const isDeclared = base.isDeclared === undefined || path.isDeclared === undefined ? undefined : base.isDeclared && path.isDeclared;

	return withDeclared({ field: fieldOfSegments(segments), raw: `${base.raw}.${path.raw}`, segments }, isDeclared);
}

/**
 * `raw` read as a path of `grammar`. Refuses an empty segment outside a filter, a `__proto__`, `constructor` or `prototype` segment, a
 * `$`-prefixed one other than the grammar's positional forms, more than one `$` in an update path, and a zero-led index
 * a schema calls a position. `resolve` reads each segment by a schema; without one, digits stay `digits`. `prefix` is
 * what the path is read below, e.g. an `$elemMatch`'s array.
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
		if (!isPositionalSegment(segment.segment)) read.push(text);
	}

	if (segments.filter(segment => segment.kind === 'positional').length > 1) throw new ClauseError('PositionalCount', raw, `Too many positional (i.e. '$') elements found in path '${raw}'`);

	return withDeclared({ field: fieldOfSegments(segments), raw, segments }, isDeclared);
}

function positionalSegment(raw: string, text: string, index: number, isLast: boolean, grammar: PathGrammar): Segment {
	const match = FilteredSegment.exec(text) ?? /^\$\[(.*)\]$/.exec(text);
	const isPositionalForm = text === '$' || match !== null;

	if (isPositionalForm && index === 0 && grammar === 'update') {
		throw new ClauseError('OperatorSegment', raw, text === '$' ? `Cannot have positional (i.e. '$') element in the first position in path '${raw}'` : `Cannot have array filter identifier (i.e. '$[<id>]') element in the first position in path '${raw}'`);
	}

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
	// A filter names an empty segment as any other, as mongod reads it; the other grammars refuse one, as mongod does.
	if (text === '' && grammar !== 'filter') throw new ClauseError('EmptySegment', raw, emptySegmentRefusal(raw, grammar));
	if (isUnsafeKey(text)) throw new ClauseError('UnsafeKey', raw, `The path '${raw}' names '${text}', which no field may be named`);

	if (text.startsWith('$')) return { segment: positionalSegment(raw, text, index, isLast, grammar) };

	const reading = resolve?.(prefix, text);

	// Aggregation reads every segment as a field name, digits included; so does a path's first segment.
	if (grammar === 'expression' || index === 0 || !Digits.test(text)) return { isDeclared: reading?.isDeclared, segment: { kind: reading?.kind === 'key' ? 'key' : 'field', text } };

	const kind = reading?.kind ?? 'digits';

	// A zero-led position can't be an index: mongod reads it as a field, which no element has.
	if (kind === 'index' && text.length > 1 && text.startsWith('0')) throw new ClauseError('MalformedIndex', raw, `The path '${raw}' has a malformed index '${text}'`);
	if (kind === 'index') return { isDeclared: reading?.isDeclared, segment: { index: Number(text), kind, text } };

	return { isDeclared: reading?.isDeclared, segment: { kind, text } };
}

/** The segment `key` is inside a value: a `valueKey` where no path could name it, a `key` of digits, a `field` otherwise. */
export function valueKeySegment(key: string): Segment {
	if (key === '' || key.startsWith('$') || key.includes('.') || isUnsafeKey(key)) return { kind: 'valueKey', text: key };

	return Digits.test(key) ? { kind: 'key', text: key } : { kind: 'field', text: key };
}

function withDeclared(path: FieldPath, isDeclared: boolean | undefined): FieldPath {
	return isDeclared === undefined ? path : { ...path, isDeclared };
}
