import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PathConflict, PathTrie } from './path-trie.js';
import { FilteredSegment } from './segments.js';

function conflictAfter(earlier: readonly string[], raw: string): PathConflict | undefined {
	const trie = new PathTrie();

	for (const path of earlier) trie.add(path);

	return trie.conflict(raw);
}

/** `conflict` as every pair of paths reads it: the earliest of `earlier` that `raw` conflicts with, and where. */
function pairwiseConflict(earlier: readonly string[], raw: string): PathConflict | undefined {
	const segments = raw.split('.');

	for (const [index, other] of earlier.entries()) {
		const theirs = other.split('.');
		let shared = 0;

		while (shared < segments.length && shared < theirs.length && segments[shared] === theirs[shared]) shared++;

		const earlierEntry = { index, raw: other };

		if (shared === theirs.length) return { at: other, earlier: earlierEntry };
		if (shared === segments.length) return { at: raw, earlier: earlierEntry };
		if (shared > 0 && FilteredSegment.test(segments[shared]!) !== FilteredSegment.test(theirs[shared]!)) return { at: segments.slice(0, shared).join('.'), earlier: earlierEntry };
	}

	return undefined;
}

describe('PathTrie.conflict()', () => {
	it('names the shorter path, or the list two paths part at', () => {
		assert.deepEqual(conflictAfter(['a.b'], 'a.b'), { at: 'a.b', earlier: { index: 0, raw: 'a.b' } });
		assert.deepEqual(conflictAfter(['a.b'], 'a.b.c.d'), { at: 'a.b', earlier: { index: 0, raw: 'a.b' } });
		assert.deepEqual(conflictAfter(['a.b.c.d'], 'a.b'), { at: 'a.b', earlier: { index: 0, raw: 'a.b.c.d' } });
		assert.deepEqual(conflictAfter(['list.$[].x'], 'list.0.y'), { at: 'list', earlier: { index: 0, raw: 'list.$[].x' } });
		assert.deepEqual(conflictAfter(['a.list.0.x'], 'a.list.$[e].y'), { at: 'a.list', earlier: { index: 0, raw: 'a.list.0.x' } });
		assert.deepEqual(conflictAfter(['long.segment.names.here'], 'long.segment.$[].x'), { at: 'long.segment', earlier: { index: 0, raw: 'long.segment.names.here' } });
	});

	it('finds none where two paths part at the same kind of segment', () => {
		assert.equal(conflictAfter(['a.b.c'], 'a.b.d'), undefined);
		assert.equal(conflictAfter(['list.$[e].x'], 'list.$[f].y'), undefined);
		assert.equal(conflictAfter(['list.$[].x'], 'list.$[e].y'), undefined);
		assert.equal(conflictAfter(['list.$.x'], 'list.0.y'), undefined);
		assert.equal(conflictAfter(['a.x'], 'b.x'), undefined);
	});

	it('names the earliest path it conflicts with, and where it conflicts with that one', () => {
		assert.deepEqual(conflictAfter(['a.$[].c', 'a.b'], 'a.b.d'), { at: 'a', earlier: { index: 0, raw: 'a.$[].c' } });
		assert.deepEqual(conflictAfter(['a.b', 'a.$[].c'], 'a.b.d'), { at: 'a.b', earlier: { index: 0, raw: 'a.b' } });
		assert.deepEqual(conflictAfter(['x', 'a.b.c', 'a'], 'a.b'), { at: 'a.b', earlier: { index: 1, raw: 'a.b.c' } });
	});

	it('answers as comparing every pair of paths does', async () => {
		const segment = fc.constantFrom('a', 'b', '0', '1', '$', '$[]', '$[e]', '$[f]');
		const path = fc.array(segment, { maxLength: 5, minLength: 1 }).map(segments => segments.join('.'));

		await fc.assert(fc.property(fc.array(path, { maxLength: 12 }), (paths) => {
			const trie = new PathTrie();

			for (const [index, raw] of paths.entries()) {
				assert.deepEqual(trie.conflict(raw), pairwiseConflict(paths.slice(0, index), raw), `${raw} after ${JSON.stringify(paths.slice(0, index))}`);
				trie.add(raw);
			}
		}), { numRuns: 2000 });
	});
});

describe('PathTrie.above() and holdsBelow()', () => {
	const trieOf = (paths: readonly string[]) => {
		const trie = new PathTrie();

		for (const path of paths) trie.add(path);

		return trie;
	};

	it('name the nearest path above one, and tell one with a path below it', () => {
		const trie = trieOf(['a', 'a.b', 'ab', 'c.d.e']);

		assert.equal(trie.above('a'), undefined);
		assert.equal(trie.above('a.b.c.d'), 'a.b');
		assert.equal(trie.above('ab.c'), 'ab');
		assert.equal(trie.above('c.d'), undefined);
		assert.equal(trie.holdsBelow('c.d'), true);
		assert.equal(trie.holdsBelow('c.d.e'), false);
		assert.equal(trie.holdsBelow('b'), false);
	});

	it('read the empty path as above every other', () => {
		assert.equal(trieOf(['']).above('a.b'), '');
		assert.equal(trieOf(['']).above(''), undefined);
		assert.equal(trieOf(['a']).holdsBelow(''), true);
	});

	it('answer as comparing every pair does', async () => {
		const path = fc.array(fc.constantFrom('a', 'b', '1'), { maxLength: 4, minLength: 1 }).map(segments => segments.join('.'));

		await fc.assert(fc.property(fc.array(path, { maxLength: 6 }), path, (paths, raw) => {
			const above = paths.filter(other => raw.startsWith(`${other}.`)).sort((a, b) => b.length - a.length)[0];

			assert.equal(trieOf(paths).above(raw), above);
			assert.equal(trieOf(paths).holdsBelow(raw), paths.some(other => other.startsWith(`${raw}.`)));
		}));
	});
});
