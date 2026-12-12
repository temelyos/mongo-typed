/** This build beside a published copy that loaded first, and had parsed already: it finds the store of WeakMaps 3.4.2 made. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { copyCases } from './published-copy-cases.js';

const published = await import('mongo-typed-3.4.2/clauses') as unknown as typeof import('../src/clauses/index.js');
const gt = Object.assign(Object.create(null) as object, { $gt: 1 });
const early = { filter: published.parseFilter({ a: gt }), update: published.parseUpdate({ $set: { a: 1 } }, { ignoreUndefined: true }) };
const source = await import('../src/clauses/index.js');

describe('a published copy loaded first', () => {
	copyCases(published, source, 'its trees through this build');
	copyCases(source, published, 'this build\'s trees through it');

	it('a tree it parsed before this build loaded', () => {
		for (const library of [published, source]) {
			assert.equal(Object.getPrototypeOf((library.serialize(early.filter) as { a: object }).a), null);

			const mapped = library.mapValues(early.update, library.pathMatcher(['a']), () => ({ b: undefined, c: 1 }));

			assert.deepEqual(Object.keys((library.serialize(mapped) as { $set: { a: object } }).$set.a), ['c']);
		}
	});
});
