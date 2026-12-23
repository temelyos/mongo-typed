/* eslint-disable perfectionist/sort-objects -- Where a clause sits among its object's keys is what's tested: filters here are written in the order under test. */
/**
 * `replaceClauses`' `{ and: filters }`: a field clause replaced by filters ANDed into the object holding it, through
 * the object's one `$and`, so no key of theirs meets the object's or another's. Its meaning is checked by conjuncts: an
 * object matches what each of its keys matches and each arm of its `$and`, so two objects holding the same conjuncts
 * (an `$and` read as its arms', each compared whole) match the same rows. The drawn cases are
 * test/and-in-place-cases.ts', which test/mongod/structural.spec.ts asks mongod about.
 */
import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { AndedFilters, FilterTree } from '../index.js';

import { arbAndCase, assertMeaning, built, changed, isSameMeaning, PLACES } from '../../../test/and-in-place-cases.js';
import { isClauseTree, MAX_DEPTH, parseFilter, pathMatcher, replaceClauses, serialize, withoutOperator } from '../index.js';

const MARKER = 'zMarker';

type Raw = Record<string, unknown>;

function andInto(raw: Raw, filters: readonly FilterTree[], paths = [MARKER]): Raw {
	return serialize(replaceClauses(parseFilter(raw), pathMatcher(paths), () => ({ and: filters }))) as Raw;
}

describe('replaceClauses: { and } ANDs filters into the object holding the clause', () => {
	const sized = parseFilter({ $and: [{ items: { $size: 0 } }], code: { $exists: true } });
	const over = parseFilter({ $expr: { $gt: ['$a', 1] } });
	const under = parseFilter({ $expr: { $lt: ['$b', 1] } });

	it('adds an $and where the object holds none, where the first replaced clause sat', () => {
		assert.deepEqual(andInto({ a: 1, [MARKER]: true, b: 2 }, [sized, over]), {
			$and: [{ $and: [{ items: { $size: 0 } }], code: { $exists: true } }, { $expr: { $gt: ['$a', 1] } }],
			a: 1,
			b: 2
		});
		assert.deepEqual(Object.keys(andInto({ a: 1, [MARKER]: true, b: 2 }, [over])), ['a', '$and', 'b']);
	});

	it("appends to the object's own $and, before or after the clause, at the root and in an $or or $nor arm", () => {
		assert.deepEqual(andInto({ $and: [{ name: 'x' }], [MARKER]: true }, [sized]), { $and: [{ name: 'x' }, { $and: [{ items: { $size: 0 } }], code: { $exists: true } }] });
		assert.deepEqual(andInto({ [MARKER]: true, $and: [{ name: 'x' }] }, [over]), { $and: [{ name: 'x' }, { $expr: { $gt: ['$a', 1] } }] });
		assert.deepEqual(andInto({ $or: [{ $and: [{ name: 'x' }], [MARKER]: true }, { name: 'b' }] }, [sized]), {
			$or: [{ $and: [{ name: 'x' }, { $and: [{ items: { $size: 0 } }], code: { $exists: true } }] }, { name: 'b' }]
		});
		assert.deepEqual(andInto({ $nor: [{ $and: [{ name: 'x' }], [MARKER]: true }] }, [sized]), {
			$nor: [{ $and: [{ name: 'x' }, { $and: [{ items: { $size: 0 } }], code: { $exists: true } }] }]
		});
	});

	it('takes two $expr, and two $and, into one object: each its own arm', () => {
		const tree = parseFilter({ $or: [{ $and: [{ name: 'x' }], isEmpty: true, isFull: true }, { name: 'b' }] });
		const replaced = replaceClauses(tree, pathMatcher(['isEmpty', 'isFull']), clause => ({ and: [clause.path.raw === 'isFull' ? over : under] }));

		assert.deepEqual(serialize(replaced), { $or: [{ $and: [{ name: 'x' }, { $expr: { $lt: ['$b', 1] } }, { $expr: { $gt: ['$a', 1] } }] }, { name: 'b' }] });
		assert.deepEqual(andInto({ [MARKER]: true }, [sized, sized]), { $and: [{ $and: [{ items: { $size: 0 } }], code: { $exists: true } }, { $and: [{ items: { $size: 0 } }], code: { $exists: true } }] });
	});

	it("goes into an $and a clause of the same object returned, and into one the walk emptied it's own of", () => {
		const tree = parseFilter({ a: 1, [MARKER]: true });
		const replaced = replaceClauses(tree, pathMatcher(['a', MARKER]), clause => (clause.path.raw === 'a' ? { arms: [parseFilter({ c: 1 })], kind: 'logical', op: '$and' } : { and: [over] }));

		assert.deepEqual(serialize(replaced), { $and: [{ c: 1 }, { $expr: { $gt: ['$a', 1] } }] });
		assert.deepEqual(serialize(replaceClauses(parseFilter({ $and: [{ a: 1 }], [MARKER]: true }), pathMatcher(['a', MARKER]), clause => (clause.path.raw === 'a' ? null : { and: [over] }))), { $and: [{ $expr: { $gt: ['$a', 1] } }] });
	});

	it('reaches an element filter, read below its array', () => {
		assert.deepEqual(andInto({ xs: { $elemMatch: { [MARKER]: true, k: 1 } } }, [parseFilter({ q: 1 })], [`xs.${MARKER}`]), { xs: { $elemMatch: { $and: [{ q: 1 }], k: 1 } } });
		assert.throws(() => andInto({ xs: { $elemMatch: { [MARKER]: true, k: 1 } } }, [over], [`xs.${MARKER}`]), { code: 'InvalidClause' });
	});

	it('drops an empty filter, which adds nothing to the AND: { and: [{}] } is { and: [] } is null', () => {
		assert.deepEqual(andInto({ a: 1, [MARKER]: true }, [parseFilter({})]), { a: 1 });
		assert.deepEqual(andInto({ a: 1, [MARKER]: true }, [parseFilter({}), over]), { a: 1, $and: [{ $expr: { $gt: ['$a', 1] } }] });
		assert.deepEqual(andInto({ a: 1, [MARKER]: true }, []), { a: 1 });

		for (const filters of [[parseFilter({})], [], [parseFilter({}), parseFilter({})]]) {
			assert.deepEqual(andInto({ $or: [{ [MARKER]: true }, { b: 1 }], a: 1 }, filters), { a: 1 });
			assert.throws(() => andInto({ $nor: [{ [MARKER]: true }] }, filters), { code: 'TransformRefused' });
		}
	});

	it('keeps the emptied-arm rule: an arm the walk left matching every row widens an $or (dropped, or refused), and a $nor (refused)', () => {
		const expr = { $gt: ['$a', 1] };

		assert.throws(() => withoutOperator(parseFilter({ $or: [{ $and: [{}, { $expr: expr }] }, { b: 1 }] }), '$expr'), { code: 'TransformRefused' });
		assert.throws(() => withoutOperator(parseFilter({ $nor: [{ $and: [{}, { $expr: expr }] }] }), '$expr'), { code: 'TransformRefused' });
		assert.throws(() => replaceClauses(parseFilter({ $nor: [{ $and: [{}, { a: 1 }] }] }), pathMatcher(['a']), () => null), { code: 'TransformRefused' });

		// { and: [{}] } plants no {}: what it builds is refused as any arm left empty is.
		const built = replaceClauses(parseFilter({ $or: [{ c1: 1, c2: 1 }, { b: 1 }] }), pathMatcher(['c1', 'c2']), clause => ({ and: [parseFilter(clause.path.raw === 'c1' ? {} : { $expr: expr })] }));

		assert.deepEqual(serialize(built), { $or: [{ $and: [{ $expr: expr }] }, { b: 1 }] });
		assert.throws(() => withoutOperator(built, '$expr'), { code: 'TransformRefused' });
		// An arm left holding only an $and of {} is emptied too: it matches every row.
		assert.throws(() => replaceClauses(parseFilter({ $nor: [{ a: 1, $and: [{}] }] }), pathMatcher(['a']), () => null), { code: 'TransformRefused' });
		assert.throws(() => withoutOperator(parseFilter({ $or: [{ $expr: expr, $or: [{}, { $and: [{}] }] }, { b: 1 }] }), '$expr'), { code: 'TransformRefused' });

		// The same in one call or several, in either order.
		const raw = { $nor: [{ zA: 1, $and: [{ a: 1 }] }] };
		const into = (clause: { path: { raw: string } }) => (clause.path.raw === 'zA' ? { and: [parseFilter({})] } : null);

		assert.throws(() => replaceClauses(parseFilter(raw), pathMatcher(['zA', 'a']), into), { code: 'TransformRefused' });
		assert.throws(() => replaceClauses(replaceClauses(parseFilter(raw), pathMatcher(['zA']), into), pathMatcher(['a']), into), { code: 'TransformRefused' });
		assert.throws(() => replaceClauses(replaceClauses(parseFilter(raw), pathMatcher(['a']), into), pathMatcher(['zA']), into), { code: 'TransformRefused' });
	});

	it('keeps an arm the walk took nothing from as it was, {} too: only an arm it took a clause from is emptied', () => {
		const total = parseFilter({ total: 1 });
		const full = (raw: Raw) => serialize(replaceClauses(parseFilter(raw), pathMatcher(['isFull']), () => ({ and: [total] })));

		// 3.1.0 and 3.2.0 refused the first two, a $nor arm emptied, and dropped the $or of the third: the {} was counted.
		assert.deepEqual(full({ $nor: [{}, { isFull: true }] }), { $nor: [{}, { $and: [{ total: 1 }] }] });
		assert.deepEqual(full({ $nor: [{ $or: [{}, { isFull: true }] }] }), { $nor: [{ $or: [{}, { $and: [{ total: 1 }] }] }] });
		assert.deepEqual(full({ $or: [{}, { isFull: true }] }), { $or: [{}, { $and: [{ total: 1 }] }] });
		assert.deepEqual(full({ $and: [{}, { isFull: true }] }), { $and: [{}, { $and: [{ total: 1 }] }] });
		// The one shape change: the same rows, the {} kept where 3.1.0 dropped the $or.
		assert.deepEqual(serialize(replaceClauses(parseFilter({ $or: [{ a: 1, b: 1 }, {}] }), pathMatcher(['a']), () => null)), { $or: [{ b: 1 }, {}] });
		assert.deepEqual(serialize(withoutOperator(parseFilter({ $or: [{ $comment: 'c', b: 1 }, {}] }), '$comment')), { $or: [{ b: 1 }, {}] });
		// An arm emptied beside the {} is emptied still: the $or drops, the $nor is refused.
		assert.deepEqual(serialize(replaceClauses(parseFilter({ $or: [{ a: 1 }, {}] }), pathMatcher(['a']), () => null)), {});
		assert.throws(() => replaceClauses(parseFilter({ $nor: [{ a: 1 }, {}] }), pathMatcher(['a']), () => null), { code: 'TransformRefused' });
		// In an $and, the emptied arm goes and the {} stays; an $and the walk left holding only {} empties the arm holding it.
		assert.deepEqual(serialize(replaceClauses(parseFilter({ $and: [{}, { a: 1 }], b: 1 }), pathMatcher(['a']), () => null)), { $and: [{}], b: 1 });
		assert.throws(() => replaceClauses(parseFilter({ $nor: [{ $and: [{}, { a: 1 }] }] }), pathMatcher(['a']), () => null), { code: 'TransformRefused' });
	});

	it("parses each arm where it lands: the tree's depth, and the planner's rules", () => {
		const deep = (levels: number): unknown => (levels === 0 ? 1 : [deep(levels - 1)]);
		// The root, the $and's list, the arm's object, then the field's lists: 3 + levels.
		const fits = parseFilter({ v: deep(MAX_DEPTH.filter - 3) });

		assert.ok(andInto({ [MARKER]: true }, [fits]));
		assert.throws(() => andInto({ [MARKER]: true }, [parseFilter({ v: deep(MAX_DEPTH.filter - 2) })]), { code: 'NestingDepth' });
		assert.throws(() => andInto({ $nor: [{ [MARKER]: true }] }, [parseFilter({ $text: { $search: 'x' } })]), { code: 'RefusedPlan' });
		assert.throws(() => andInto({ $text: { $search: 'y' }, [MARKER]: true }, [parseFilter({ $text: { $search: 'x' } })]), { code: 'RefusedPlan' });
	});

	it('keeps the brand, leaves its input as given, and is refused where and lists no trees', () => {
		const raw = { $and: [{ name: 'x' }], [MARKER]: true };
		const tree = parseFilter(raw);
		const replaced = replaceClauses(tree, pathMatcher([MARKER]), () => ({ and: [over] }));

		assert.ok(isClauseTree(replaced));
		assert.deepEqual(serialize(tree), raw);
		const [kept, given] = [replaced.clauses[0], tree.clauses[0]];

		assert.ok(kept?.kind === 'logical' && given?.kind === 'logical');
		assert.equal(kept.arms[0], given.arms[0], 'shares the arms it keeps');
		assert.throws(() => replaceClauses(tree, pathMatcher([MARKER]), () => ({ and: 'x' as never })), TypeError);
	});

	it('takes in only filter trees a parse or transform made, as and() does', () => {
		const tree = parseFilter({ [MARKER]: true });
		const unbranded = 'an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)';
		const otherMajor = Object.defineProperty({ ...over }, Symbol.for('mongo-typed.tree'), { value: 2 });
		const refused = (filter: unknown, got: string) => assert.throws(() => replaceClauses(tree, pathMatcher([MARKER]), () => ({ and: [filter as FilterTree] })), { message: `replaceClauses: expected a parsed filter tree, got ${got}`, name: 'TypeError' });

		refused({ ...over }, unbranded);
		refused({ clauses: [], kind: 'filter' }, unbranded);
		refused({ name: 'x' }, unbranded);
		refused(parseFilter({ a: 1 }).clauses[0], unbranded);
		refused(otherMajor, 'a tree of mongo-typed 2');
	});

	it('refuses what replace returns past the types, by name, as a TypeError', () => {
		const tree = parseFilter({ [MARKER]: true });
		const message = 'replaceClauses: expected replace to return a clause, a list of clauses, { and: filters }, null or undefined, got';

		const unbranded = 'an unbranded object (a plain clause, a sub-tree, or a tree built, spread or cloned)';

		for (const [value, got] of [
			['x', 'a string'],
			[5, 'a number'],
			[false, 'a boolean'],
			[{ name: 'x' }, unbranded],
			[parseFilter({ b: 1 }), 'a parsed filter tree: a filter goes in { and: [filter] }'],
			[[{ and: [parseFilter({ b: 1 })] }], `a list holding ${unbranded}: { and: filters } goes alone, not in a list`],
			[[parseFilter({ b: 1 })], 'a list holding a parsed filter tree'],
			[[parseFilter({ b: 1 }).clauses[0], undefined], 'a list holding undefined'],
			[[undefined], 'a list holding undefined'],
			// oxlint-disable-next-line no-sparse-arrays -- The hole is what's tested.
			[[, parseFilter({ b: 1 }).clauses[0]], 'a list with a hole at 0']
		] as const) {
			assert.throws(() => replaceClauses(tree, pathMatcher([MARKER]), () => value as never), { message: `${message} ${got}`, name: 'TypeError' });
		}

		// A value with a kind is a clause, whatever else it holds: AndedFilters holds none.
		// @ts-expect-error -- { and, kind } is no AndedFilters.
		const both: AndedFilters = { and: [over], kind: 'field' };

		assert.ok(both);
	});
});

describe('replaceClauses: { and } matches what the object ANDed with the filters matches', () => {
	it('in every place a filter object sits, several clauses replaced by { and }, a list, a clause or null, objects left empty too: as { $and: [object, ...filters, clauses] } there, refused exactly where that or the emptied-arm rule is', async () => {
		const seen = new Set<string>();
		const guards = new Set<string>();

		await fc.assert(fc.property(arbAndCase({}, true), (drawn) => {
			const each = built(drawn);
			const result = changed(each);

			assertMeaning(each, result);
			if (result) seen.add(drawn.place.name);
			guards.add(each.guard);
		}), { numRuns: 800 });
		assert.equal(seen.size, PLACES.length, [...seen].join(', '));
		assert.deepEqual([...guards].sort(), ['drops', 'none', 'refuses']);
	});

	it('comes out the same changed in one call or one call per clause, in any order, objects left empty and {} arms too', async () => {
		await fc.assert(fc.property(arbAndCase({}, true), fc.array(fc.double({ noNaN: true }), { maxLength: 8, minLength: 8 }), (drawn, keys) => {
			const each = built(drawn);
			const order = each.paths.map((_, at) => at).sort((a, b) => keys[a]! - keys[b]!);
			const once = changed(each);
			const apart = changed(each, order);

			assert.equal(once !== undefined, apart !== undefined, `${JSON.stringify(each.given)}: refused ${once ? 'apart' : 'at once'} only`);
			if (once) assert.ok(isSameMeaning(once, apart), `${JSON.stringify(once)} and ${JSON.stringify(apart)}`);
		}), { numRuns: 500 });
	});
});
