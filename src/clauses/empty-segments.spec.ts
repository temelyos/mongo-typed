/**
 * A field named `''` is a segment of its own. A path below one spells it (`.x`), and the row's root, which has no
 * segment, is told from it by its segments, never by its spelling: so the row's own `_id`, a top-level field, or a
 * clause below such a field is never taken for another the same letters spell.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { documentValues, fieldConditions, filterReads, mapPaths, mapValues, parseDocument, parseFilter, parseUpdate, pathMatcher, removeValues, replaceClauses, serialize } from './index.js';

describe('a field named \'\'', () => {
	it('holds an _id of its own, which removeValues and mapValues take as any value; the row\'s own _id they refuse', () => {
		for (const id of ['', -13]) {
			const document = parseDocument({ '': { _id: id }, 'x': 1 }, { ignoreUndefined: true });

			assert.deepEqual(serialize(removeValues(document, () => true, site => site.value === id)), { '': {}, 'x': 1 });
			assert.deepEqual(serialize(mapValues(document, path => path.segments.length === 2, () => undefined)), { '': {}, 'x': 1 });
		}

		assert.throws(() => removeValues(parseDocument({ _id: '', x: 1 }), () => true, site => site.value === ''), { code: 'TransformRefused', path: '_id' });
		assert.throws(() => mapValues(parseDocument({ _id: 'r1', x: 1 }, { ignoreUndefined: true }), pathMatcher(['_id']), () => undefined), { code: 'TransformRefused', path: '_id' });
	});

	it('is a document\'s field mapValues reaches, at the top as below, and spells the paths below it', () => {
		assert.deepEqual(serialize(mapValues(parseDocument({ '': 1, 'a': 1 }), () => true, () => 2)), { '': 2, 'a': 2 });
		assert.deepEqual(documentValues(parseDocument({ '': { a: 1 } })).map(({ path }) => [path.raw, path.segments.length]), [['', 1], ['.a', 2]]);
	});

	it('reads its element filter below it: a matcher of a top-level field doesn\'t reach in, and the paths spell it', () => {
		const filter = parseFilter({ '': { $elemMatch: { x: 1 } }, 'y': 1 });

		assert.deepEqual(serialize(replaceClauses(filter, pathMatcher(['x']), () => null)), { '': { $elemMatch: { x: 1 } }, 'y': 1 });
		assert.deepEqual(fieldConditions(filter).map(({ path }) => [path.raw, path.segments.length]), [['', 1], ['.x', 2], ['y', 1]]);
	});

	it('is read by a filter as a field, not the whole row', () => {
		assert.equal(filterReads(parseFilter({ '': 1 })).isWholeRow, false);
		assert.deepEqual(filterReads(parseFilter({ '': 1 })).paths.map(({ segments }) => segments.length), [1]);
	});

	it('below a $pull\'s list, keeps the list a rename moves: refused as one it can\'t follow', () => {
		assert.throws(() => mapPaths(parseUpdate({ $pull: { a: { '': false } } }), [{ from: 'a', to: 'b' }]), { code: 'TransformRefused' });
		assert.deepEqual(serialize(mapPaths(parseUpdate({ $pull: { a: { '': false } }, $set: { c: 1 } }), [{ from: 'c', to: 'd' }])), { $pull: { a: { '': false } }, $set: { d: 1 } });
	});
});
