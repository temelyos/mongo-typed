import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FilterTree } from './index.js';

import { arbDocument, arbExpression, arbFilter, arbProjection, arbUpdate } from '../testing/index.js';
import { serializeFilter } from './filter/serialize.js';
import { and, flatten, isClauseTree, mapPaths, mapValues, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, pathMatcher, replaceClauses, serialize, split } from './index.js';
import { optionsOf, parsedFrom, readWith, sourceOf } from './shared/raw.js';
import { serializeUpdate } from './update/serialize.js';

/** `value` and everything it holds, frozen. */
function frozenDeep<T>(value: T): T {
	if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(frozenDeep);

	return value;
}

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
	it('is kept beside the tree, never on a node', async () => {
		await fc.assert(fc.property(arbFilter(), arbUpdate(), arbProjection(), arbExpression(), arbDocument(), (filter, { arrayFilters, update }, projection, expression, document) => {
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
		const edited = replaceClauses(filter, pathMatcher(['status']), clause => ({ ...clause, condition: { kind: 'equals', value: 'closed' } }));

		assert.deepEqual(serialize(edited), { name: 'a', status: 'closed' });
		assert.deepEqual(serialize(filter), { name: 'a', status: { $in: ['open', 'held'] } });

		// A spread root carries no brand, so only the serialiser itself writes it: from its parts.
		const update = parseUpdate({ $set: { a: 1 } });
		const spread = { ...update };

		assert.deepEqual(serializeUpdate(spread), { $set: { a: 1 } });
		assert.notEqual(serializeUpdate(spread), serializeUpdate(update));
	});

	it('serialises a node built by hand from its parts', () => {
		const tree: FilterTree = { clauses: [{ condition: { kind: 'equals', value: 1 }, kind: 'field', path: { field: 'a', raw: 'a', segments: [{ kind: 'field', text: 'a' }] } }], kind: 'filter' };

		assert.deepEqual(serializeFilter(tree), { a: 1 });
		assert.throws(() => serialize(tree), TypeError, 'a root built by hand carries no brand');
	});

	it('shows nowhere on the node, and no copy of one has it', () => {
		const raw = { a: { $gt: 1 } };
		const { clauses: [clause] } = parseFilter(raw);
		const condition = (clause as { condition: object }).condition;

		assert.deepEqual(sourceOf(condition), { $gt: 1 });
		assert.deepEqual(Reflect.ownKeys(condition), ['kind', 'ops']);
		assert.deepEqual(condition, { kind: 'operators', ops: [{ op: '$gt', value: 1 }] });
		assert.equal(JSON.stringify(condition), '{"kind":"operators","ops":[{"op":"$gt","value":1}]}');

		const assigned: object = Object.assign({}, condition);

		for (const copy of [{ ...condition }, assigned, structuredClone(condition), JSON.parse(JSON.stringify(condition)) as object, Object.create(condition) as object]) assert.equal(sourceOf(copy), undefined);
	});

	it('can\'t be given by data: no key of an object reads as one', () => {
		const sent = JSON.parse('{ "#options": { "outerDepth": 9 }, "#source": { "a": 1 }, "__proto__": { "source": 1 }, "clauses": [], "kind": "filter", "source": { "a": 1 }, "options": { "outerDepth": 9 } }') as object;

		assert.equal(sourceOf(sent), undefined);
		assert.deepEqual(optionsOf(sent), {});
		assert.ok(!isClauseTree(sent));
	});

	it('is kept of a frozen node too, parsed or made before it was frozen or after', () => {
		const raw = { a: 1 };
		const node = parsedFrom(Object.freeze({ kind: 'late' }), raw);

		readWith(node, { outerDepth: 1 });
		assert.equal(sourceOf(node), raw);
		assert.deepEqual(optionsOf(node), { outerDepth: 1 });

		const given = { $and: [{ a: { $gt: 1 } }, { b: 1 }], c: { $in: [2, 1] } };
		const frozen = frozenDeep(parseFilter(given));

		assert.deepEqual(serialize(frozen), given);
		assert.deepEqual(serialize(and(frozen, parseFilter({ d: 1 }))), { $and: [given, { d: 1 }] });
		assert.deepEqual(serialize(flatten(frozen)), { a: { $gt: 1 }, b: 1, c: { $in: [2, 1] } });
		assert.deepEqual(serialize(mapPaths(frozen, [{ from: 'b', to: 'e' }])), { ...given, $and: [{ a: { $gt: 1 } }, { e: 1 }] });
		assert.deepEqual(serialize(mapValues(frozen, pathMatcher(['b']), () => 2)), { ...given, $and: [{ a: { $gt: 1 } }, { b: 2 }] });
		assert.deepEqual(serialize(split(frozen, clause => clause.kind === 'field' && clause.path.raw === 'b').rest), { ...given, $and: [{ a: { $gt: 1 } }] });
	});
});
