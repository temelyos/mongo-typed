import { FilteredSegment } from './segments.js';

/** Where an earlier path conflicts with a later one: the earlier path, and the path they conflict at. */
export interface PathConflict {
	at: string,
	earlier: PathEntry
}

/** A path added to a {@link PathTrie}, with the order it came in. */
export interface PathEntry {
	index: number,
	raw: string
}

interface TrieNode {
	below?: PathEntry,
	belowFiltered?: PathEntry,
	belowPlain?: PathEntry,
	children: Map<string, TrieNode>,
	end?: PathEntry
}

function isFiltered(segment: string): boolean {
	return FilteredSegment.test(segment);
}

/**
 * Dotted paths added in order, asked which earlier one a new one overlaps (is, lies above or below), in one walk of
 * the new path: the checks that would compare every pair of paths.
 */
export class PathTrie {
	private readonly _root: TrieNode = { children: new Map() };
	private _size = 0;

	/** Adds `raw`, after the paths added before it. */
	add(raw: string): void {
		const entry = { index: this._size++, raw };
		let node = this._root;

		for (const segment of raw.split('.')) {
			node.below ??= entry;
			if (isFiltered(segment)) node.belowFiltered ??= entry;
			else node.belowPlain ??= entry;

			let child = node.children.get(segment);

			if (!child) node.children.set(segment, child = { children: new Map() });
			node = child;
		}

		node.below ??= entry;
		node.end ??= entry;
	}

	/**
	 * The earliest path `raw` conflicts with as two writes of one update do: one is the other or lies below it, or they
	 * part at a list one reaches by `$[]`/`$[identifier]` and the other by anything else. `at` is MongoDB's word for
	 * where: the shorter path, or the list they part at.
	 */
	conflict(raw: string): PathConflict | undefined {
		let found: PathEntry | undefined;
		// Where `found`'s prefix ends in `raw`: the prefix is sliced once, for the answer, never per segment.
		let foundEnd = 0;
		const take = (earlier: PathEntry | undefined, end: number) => {
			if (earlier && (!found || earlier.index < found.index)) {
				found = earlier;
				foundEnd = end;
			}
		};
		const answer = (): PathConflict | undefined => found && { at: raw.slice(0, foundEnd), earlier: found };
		let node: TrieNode | undefined = this._root;
		let end = -1;

		for (const segment of raw.split('.')) {
			if (end >= 0) {
				take(node.end, end);
				take(isFiltered(segment) ? node.belowPlain : node.belowFiltered, end);
			}

			end += segment.length + 1;
			node = node.children.get(segment);
			if (!node) return answer();
		}

		take(node.below, raw.length);

		return answer();
	}

	/** The earliest path `raw` is, lies above or lies below. */
	overlap(raw: string): PathEntry | undefined {
		let found: PathEntry | undefined;
		let node: TrieNode | undefined = this._root;

		for (const segment of raw.split('.')) {
			if (node.end && (!found || node.end.index < found.index)) found = node.end;

			node = node.children.get(segment);
			if (!node) return found;
		}

		return node.below && (!found || node.below.index < found.index) ? node.below : found;
	}
}
