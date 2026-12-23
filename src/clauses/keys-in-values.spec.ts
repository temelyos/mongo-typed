import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import type { FieldPath } from './path.js';
import type { ValueSite } from './sites.js';

import { arbKeyedValue, cloneClause, isSameClause } from '../testing/index.js';
import { filterCodec } from '../zod/index.js';
import { canonical, comparisons, deferredParts, equalityPins, isClauseError, mapPaths, mapValues, parseDocument, parseFilter, parseUpdate, pathMatcher, serialize, serializeArrayFilters, storedValues } from './index.js';
import { isUnsafeKey } from './unsafe-keys.js';

interface Position {
	build: (value: unknown) => unknown,
	parse: (raw: unknown) => Tree,
	/** Read as an upsert's seed, as `equalityPins(filter, 'mongoSeed')` reads it. */
	seed?: boolean,
	/** What of the tree `build`'s clause is, written back: the tree whole by default. */
	write?: (tree: Tree) => unknown
}

type Tree = Parameters<typeof mapValues>[0];

const filter = (raw: unknown) => parseFilter(raw);
const update = (raw: unknown) => parseUpdate(raw);

/** Each place a clause holds a value, as a clause holding `value` there, and how it is read. */
const positions: Readonly<Record<string, Position>> = {
	'$addToSet': { build: value => ({ $addToSet: { a: value } }), parse: update },
	'$addToSet $each': { build: value => ({ $addToSet: { a: { $each: [value] } } }), parse: update },
	'$all': { build: value => ({ a: { $all: [value] } }), parse: filter },
	'$comment': { build: value => ({ $comment: value }), parse: filter },
	'$elemMatch $eq': { build: value => ({ a: { $elemMatch: { $eq: value } } }), parse: filter },
	'$elemMatch field': { build: value => ({ a: { $elemMatch: { b: value } } }), parse: filter },
	'$elemMatch of DBRef keys': { build: value => ({ a: { $elemMatch: { $ref: value, x: 1 } } }), parse: filter },
	'$eq': { build: value => ({ a: { $eq: value } }), parse: filter },
	'$exists': { build: value => ({ a: { $exists: value } }), parse: filter },
	'$gt': { build: value => ({ a: { $gt: value } }), parse: filter },
	'$in': { build: value => ({ a: { $in: [value] } }), parse: filter },
	'$literal': { build: value => [{ $set: { a: { $literal: value } } }], parse: update },
	'$max': { build: value => ({ $max: { a: value } }), parse: update },
	'$ne': { build: value => ({ a: { $ne: value } }), parse: filter },
	'$nin': { build: value => ({ a: { $nin: [value] } }), parse: filter },
	'$not $eq': { build: value => ({ a: { $not: { $eq: value } } }), parse: filter },
	'$pull': { build: value => ({ $pull: { a: value } }), parse: update },
	'$pull $eq': { build: value => ({ $pull: { a: { $eq: value } } }), parse: update },
	'$pullAll': { build: value => ({ $pullAll: { a: [value] } }), parse: update },
	'$pull of DBRef keys': { build: value => ({ $pull: { a: { $id: value, $ref: 'c' } } }), parse: update },
	'$push': { build: value => ({ $push: { a: value } }), parse: update },
	'$push $each': { build: value => ({ $push: { a: { $each: [value] } } }), parse: update },
	'$replaceWith $literal': { build: value => [{ $replaceWith: { $literal: value } }], parse: update },
	'$set': { build: value => ({ $set: { a: value } }), parse: update },
	'$set _id': { build: value => ({ $set: { _id: value } }), parse: update },
	'$setOnInsert': { build: value => ({ $setOnInsert: { a: value } }), parse: update },
	'$unset': { build: value => ({ $unset: { a: value } }), parse: update },
	'a document': { build: value => ({ a: value }), parse: raw => parseDocument(raw) },
	'a document _id': { build: value => ({ _id: value }), parse: raw => parseDocument(raw) },
	'an array filter': {
		build: value => ({ arrayFilters: [{ e: value }], update: { $set: { 'a.$[e]': 1 } } }),
		parse: raw => parseUpdate((raw as { update: object }).update, { arrayFilters: (raw as { arrayFilters: object[] }).arrayFilters }),
		write: tree => ({ arrayFilters: serializeArrayFilters((tree as Extract<ReturnType<typeof parseUpdate>, { form: 'operators' }>).arrayFilters), update: serialize(tree) })
	},
	'an array filter of DBRef keys': {
		build: value => ({ arrayFilters: [{ e: { $elemMatch: { $id: value, x: 1 } } }], update: { $set: { 'a.$[e].v': 1 } } }),
		parse: raw => parseUpdate((raw as { update: object }).update, { arrayFilters: (raw as { arrayFilters: object[] }).arrayFilters }),
		write: tree => ({ arrayFilters: serializeArrayFilters((tree as Extract<ReturnType<typeof parseUpdate>, { form: 'operators' }>).arrayFilters), update: serialize(tree) })
	},
	'a seed': { build: value => ({ a: value }), parse: filter, seed: true },
	'a seed _id': { build: value => ({ _id: { $eq: value } }), parse: filter, seed: true },
	'a value compared whole': { build: value => ({ a: value }), parse: filter }
};

function attempt<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if (isClauseError(error)) return undefined;
		throw error;
	}
}

/** The segments that are positions, which a key no path can name is none of. */
const positionKinds: ReadonlySet<string> = new Set(['all', 'filtered', 'index', 'positional']);

/** Whether `path`'s segments from `base` on mark each key a path can't name as a `valueKey`, and only those. */
function marksValueKeys(path: FieldPath, base: number): boolean {
	return path.segments.slice(base).every(({ kind, text }) => positionKinds.has(kind) || (kind === 'valueKey') === (text === '' || text.startsWith('$') || text.includes('.') || isUnsafeKey(text)));
}

/** Every value site of `tree`, by path, with its value, as `mapValues` meets them. */
function sites(tree: Tree): [string, unknown][] {
	const found: [string, unknown][] = [];

	mapValues(tree, () => true, (site: ValueSite) => {
		found.push([site.path.raw, site.value]);
		return site.value;
	});

	return found;
}

describe('keys inside values, drawn', () => {
	const prototype = Object.getOwnPropertyNames(Object.prototype);

	const within = pathMatcher(['a'], { relation: 'within' });

	for (const [name, { build, parse, seed, write = serialize }] of Object.entries(positions)) {
		// A pipeline's constant goes back in `$literal` only where it would read as an expression.
		const isPipeline = name.includes('$literal');

		it(`${name}: serialises back exactly, maps through a clone and a fresh value, and touches no prototype`, async () => {
			let taken = 0;
			let remapped = 0;
			let renames = 0;

			await fc.assert(fc.property(arbKeyedValue, arbKeyedValue, (value, fresh) => {
				const raw = build(value);
				const tree = attempt(() => parse(raw));

				if (!tree || (seed && !attempt(() => equalityPins(tree as never, 'mongoSeed')))) return;
				taken++;

				assert.ok(isSameClause(write(tree), raw));

				const cloned = mapValues(tree, () => true, ({ value: given }) => cloneClause(given));

				assert.ok(isPipeline ? isSameClause(storedValues(cloned as never).map(({ value: each }) => each), storedValues(tree as never).map(({ value: each }) => each)) : isSameClause(write(cloned), raw));

				// A fresh value at every site, where the site takes it: a reparse reads it back, at the same sites.
				const mapped = attempt(() => mapValues(tree, () => true, () => cloneClause(fresh)));

				if (mapped) {
					const reread = parse(write(mapped));

					remapped++;
					assert.ok(isSameClause(write(reread), write(mapped)));
					if (!isPipeline) assert.ok(isSameClause(sites(reread), sites(mapped)));
				}
				// Expanded, a key no path names is a valueKey below the field; renamed, the values stay.
				const expanded = tree.kind === 'filter' ? comparisons(tree, undefined, { expand: within }) : tree.kind === 'update' ? storedValues(tree, { expand: within }) : [];

				for (const { path } of expanded) assert.ok(marksValueKeys(path, 1), path.raw);
				// mapPaths takes no pipeline, and a document has no paths to move.
				if (tree.kind !== 'item' && !isPipeline) {
					try {
						const renamed = mapPaths(tree as never, [{ from: 'a', to: 'b' }]) as Tree;

						renames++;
						assert.ok(isSameClause(sites(renamed).map(([, each]) => each), sites(tree).map(([, each]) => each)));
					} catch (error) {
						if (!isClauseError(error) || error.code !== 'TransformRefused') throw error;
					}
				}
			}), { numRuns: 120, seed: 2_211 });

			assert.ok(taken > 20, `${taken} of 120 taken`);
			assert.ok(remapped > 0, 'no fresh value taken');
			// A rename is refused only where the tree reads a field it can't follow (a value compared whole, read by key).
			if (!isPipeline && !name.startsWith('a document')) assert.ok(renames > taken / 4, `${renames} of ${taken} renamed`);
			assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), prototype);
			assert.equal(Object.getPrototypeOf({}), Object.prototype);
		});
	}

	it('expand marks a key no path can name as a valueKey, at every depth, and canonical and mapPaths keep the values', async () => {
		await fc.assert(fc.property(arbKeyedValue, (value) => {
			const stored = attempt(() => parseUpdate({ $set: { a: value } }));

			if (stored) {
				for (const { path } of storedValues(stored, { expand: within })) assert.ok(marksValueKeys(path, 1), path.raw);
				assert.ok(isSameClause(sites(canonical(stored)), sites(stored)));
				assert.ok(isSameClause(sites(mapPaths(stored, [{ from: 'a', to: 'b' }])).map(([, each]) => each), sites(stored).map(([, each]) => each)));
			}

			const compared = attempt(() => parseFilter({ a: { $eq: value } }));

			if (compared) {
				for (const { path } of comparisons(compared, undefined, { expand: within })) assert.ok(marksValueKeys(path, 1), path.raw);
				assert.ok(isSameClause(sites(mapPaths(compared, [{ from: 'a', to: 'b' }])).map(([, each]) => each), sites(compared).map(([, each]) => each)));
			}
		}), { numRuns: 200, seed: 3_211 });
	});

	it('a deferred value and a filterCodec\'s decode keep it as given', async () => {
		const defer = { match: pathMatcher(['c'], { relation: 'within' }) };
		const codec = filterCodec(z.object({ a: z.any() }));

		await fc.assert(fc.property(arbKeyedValue, (value) => {
			const deferred = attempt(() => parseFilter({ 'c.x': value }, { defer }));

			if (deferred) assert.ok(isSameClause(deferredParts(deferred)[0]!.raw, { x: value }));

			const where = { a: { $eq: value } };
			const decoded = codec.safeParse(where);

			if (decoded.success) assert.ok(isSameClause(decoded.data, where));
		}), { numRuns: 200, seed: 4_211 });
	});
});
