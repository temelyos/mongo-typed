import type { Segment } from '../path.js';

/** Digits alone: an array position, or a key spelled in digits. */
export const Digits = /^\d+$/;

/** A path holding a segment of digits. */
export const NumericSegment = /(?:^|\.)\d+(?:\.|$)/;

/** A filtered positional segment as written: `$[]` or `$[identifier]`. */
export const FilteredSegment = /^\$\[(\w*)\]$/;

/** Whether `segment` is a positional operator: `$`, `$[]` or `$[identifier]`. */
export function isPositionalSegment(segment: Segment): boolean {
	return segment.kind === 'positional' || segment.kind === 'all' || segment.kind === 'filtered';
}
