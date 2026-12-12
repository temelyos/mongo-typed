import assert from 'node:assert/strict';
import { it } from 'node:test';

type Library = typeof import('../src/clauses/index.js');

/** An operator object of no prototype, which only its node's source keeps: a tree written from its parts loses it. */
const bare = (operators: Record<string, unknown>) => Object.assign(Object.create(null) as Record<string, unknown>, operators);
const isBare = (written: unknown, field: string) => Object.getPrototypeOf((written as Record<string, unknown>)[field]) === null;

/** What `maker`'s trees must keep through `taker`, another copy of the library. */
export function copyCases(maker: Library, taker: Library, names: string): void {
	it(`${names}: writes what each node was parsed from, at any depth`, () => {
		const filter = maker.parseFilter({ $or: [{ a: bare({ $gt: 1 }) }, { b: 1 }], c: bare({ $in: [2, 1] }) });

		assert.ok(isBare(taker.serialize(filter), 'c'));
		assert.ok(isBare((taker.serialize(filter) as { $or: unknown[] }).$or[0], 'a'));

		const cut = taker.replaceClauses(filter, taker.pathMatcher(['b']), clause => ({ ...clause, condition: { kind: 'equals', value: 2 } }));

		for (const library of [maker, taker]) {
			const written = library.serialize(cut) as Record<string, unknown> & { $or: unknown[] };

			assert.deepEqual(written.$or[1], { b: 2 }, 'an edited node as edited');
			assert.ok(isBare(written, 'c') && isBare(written.$or[0], 'a'), 'the others as they were');
		}

		const folded = taker.and(filter, taker.parseFilter({ d: bare({ $lt: 3 }) }));

		for (const library of [maker, taker]) {
			const { $and: [theirs, ours] } = library.serialize(folded) as { $and: [unknown, unknown] };

			assert.ok(isBare(theirs, 'c') && isBare(ours, 'd'));
		}
	});

	it(`${names}: reads what it adds as the tree was read`, () => {
		const update = maker.parseUpdate({ $set: { a: 1 } }, { ignoreUndefined: true });
		const mapped = taker.mapValues(update, taker.pathMatcher(['a']), () => ({ b: undefined, c: 1 }));

		assert.deepEqual(Object.keys((taker.serialize(mapped) as { $set: { a: object } }).$set.a), ['c']);
		assert.deepEqual(Object.keys((maker.serialize(maker.mapValues(mapped, maker.pathMatcher(['a']), () => ({ d: undefined, e: 1 }))) as { $set: { a: object } }).$set.a), ['e']);
	});
}
