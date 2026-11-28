import fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FilterTree } from './index.js';

import { arbDocument, arbExpression, arbFilter, arbProjection, arbUpdate } from '../testing/index.js';
import { parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, serialize } from './index.js';

/** Every node of `tree` holding a `raw` property that isn't a path's or a reference's own spelling (a string). */
function rawProperties(value: unknown, found: string[] = [], at = ''): string[] {
	if (value === null || typeof value !== 'object') return found;
	if (Object.hasOwn(value, 'raw') && typeof (value as { raw: unknown }).raw !== 'string') found.push(at);

	for (const [key, item] of Object.entries(value)) {
		// Values a clause holds are its data, not nodes.
		if (key !== 'value' && key !== 'values' && key !== 'each' && key !== 'spec') rawProperties(item, found, `${at}.${key}`);
	}

	return found;
}

describe('a node\'s source', () => {
	it('is kept beside the tree, never on a node', () => {
		fc.assert(fc.property(arbFilter(), arbUpdate(), arbProjection(), arbExpression(), arbDocument(), (filter, { arrayFilters, update }, projection, expression, document) => {
			for (const run of [() => parseFilter(filter), () => parseUpdate(update, { arrayFilters }), () => parseProjection(projection), () => parseExpression(expression), () => parseDocument(document)]) {
				let tree: unknown;

				try {
					tree = run();
				} catch {
					continue;
				}
				assert.deepEqual(rawProperties(tree), []);
			}
		}), { numRuns: 200 });
	});

	it('is dropped by a spread: an edited node serialises its edit, not what was parsed', () => {
		const filter = parseFilter({ name: 'a', status: { $in: ['open', 'held'] } });
		const [name, status] = filter.clauses;
		const edited: FilterTree = { ...filter, clauses: [name!, { ...status!, condition: { kind: 'equals', value: 'closed' } } as typeof status & object] };

		assert.deepEqual(serialize(edited), { name: 'a', status: 'closed' });
		assert.deepEqual(serialize(filter), { name: 'a', status: { $in: ['open', 'held'] } });

		const update = parseUpdate({ $set: { a: 1 } });
		const spread = { ...update };

		assert.deepEqual(serialize(spread), { $set: { a: 1 } });
		assert.notEqual(serialize(spread), serialize(update));
	});

	it('serialises a node built by hand from its parts', () => {
		const tree: FilterTree = { clauses: [{ condition: { kind: 'equals', value: 1 }, kind: 'field', path: { field: 'a', raw: 'a', segments: [{ kind: 'field', text: 'a' }] } }], kind: 'filter' };

		assert.deepEqual(serialize(tree), { a: 1 });
	});
});
