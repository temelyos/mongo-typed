import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isSameClause } from '../../testing/index.js';

import type { ClauseErrorCode } from '../errors.js';

import { canonical, mapValues, parseUpdate, pathMatcher, serialize, serializeArrayFilters, storedValues, writes } from '../index.js';

function refuses(update: unknown, code: ClauseErrorCode, message?: string, arrayFilters?: readonly unknown[]): void {
	assert.throws(() => parseUpdate(update, { arrayFilters }), { code, ...(message !== undefined && { message }) }, JSON.stringify(update));
}

describe('parseUpdate()', () => {
	it('serialises back exactly what it read', () => {
		for (const update of [
			{ $inc: { total: 5 }, $set: { 'lines.0.amount': 5, 'status': 'open' } },
			{ $push: { squads: { $each: ['n', 'u'], $position: 0, $slice: 3 } }, $rename: { notes: 'remarks' }, $unset: { total: '' } },
			{ $pop: { list: -1 }, $pull: { items: { $or: [{ sku: 'a' }], qty: { $gt: 1 } }, scores: { $gte: 6 }, tags: 'x' }, $pullAll: { ids: ['a'] } },
			{ $bit: { flags: { and: 1 } }, $currentDate: { at: { $type: 'date' }, seen: true }, $setOnInsert: { _id: 'x' } }
		]) {
			const tree = parseUpdate(update);

			assert.ok(isSameClause(serialize(tree), update));
			assert.deepEqual(serialize(canonical(tree)), update);
		}
	});

	it('reads positional paths with their array filters', () => {
		const tree = parseUpdate({ $set: { 'lines.$[].seen': true, 'lines.$[e].qty': 1, 'tags.$': 'x' } }, { arrayFilters: [{ $or: [{ 'e.sku': 'a' }, { 'e.sku': 'b' }] }] });

		assert.equal(tree.form, 'operators');
		assert.deepEqual(tree.arrayFilters.map(node => ('identifier' in node ? node.identifier : undefined)), ['e']);
		assert.deepEqual(writes(tree).map(({ path }) => path.field), ['lines.seen', 'lines.qty', 'tags']);
	});

	it('refuses what MongoDB refuses before it reads a row', () => {
		refuses({ $set: { a: 1 }, b: 2 }, 'MixedOperators');
		refuses({ a: 1 }, 'InvalidClause', 'Update document requires atomic operators');
		refuses({ $foo: { a: 1 } }, 'UnknownOperator');
		refuses({ $set: 'a' }, 'InvalidClause');
		refuses({ $set: { 'a.$where': 1 } }, 'OperatorSegment');
		refuses({ $set: { constructor: 'x' } }, 'UnsafeKey');
		refuses({ $set: { a: { $gt: 1 } } }, 'OperatorSegment');
		refuses({ $inc: { a: 'x' } }, 'InvalidOperand');
		refuses({ $pop: { a: 2 } }, 'InvalidOperand');
		refuses({ $push: { a: { $bogus: 1, $each: [1] } } }, 'InvalidOperand');
		refuses({ $addToSet: { a: { $each: [1], $position: 0 } } }, 'InvalidOperand');
		refuses({ $rename: { a: 1 } }, 'RenameTarget');
		refuses({ $rename: { a: 'a.b' } }, 'RenameTarget');
		refuses({ $set: { region: 'e' }, $setOnInsert: { region: 'w' } }, 'PathConflict', 'Updating the path \'region\' would create a conflict at \'region\'');
		refuses({ $set: { coach: { name: 'a' } }, $setOnInsert: { 'coach.squad': 'u' } }, 'PathConflict', 'Updating the path \'coach.squad\' would create a conflict at \'coach\'');
		refuses({ $set: { 'lines.$[e].qty': 1 } }, 'MissingArrayFilter', 'No array filter found for identifier \'e\' in path \'lines.$[e].qty\'');
		refuses({ $set: { 'lines.$[e].qty': 1 } }, 'UnusedArrayFilter', undefined, [{ 'e.sku': 'a' }, { 'f.sku': 'b' }]);
		refuses({ $set: { 'lines.$[e].qty': 1 } }, 'DuplicateArrayFilter', undefined, [{ 'e.sku': 'a' }, { 'e.qty': 1 }]);
		refuses({ $set: { 'lines.$[e].qty': 1 } }, 'InvalidIdentifier', undefined, [{ $or: [{ 'e.sku': 'a' }, { 'f.sku': 'b' }] }]);
		refuses({ $set: { 'lines.$[E].qty': 1 } }, 'InvalidIdentifier');
	});
});

describe('update pipelines', () => {
	it('reads each stage, and serialises back exactly', () => {
		const pipeline = [
			{ $set: { 'meta.at': '$$NOW', 'status': 'open', 'total': { $add: ['$a', '$b'] } } },
			{ $unset: ['draft', 'notes'] },
			{ $project: { _id: 1, total: 1 } },
			{ $replaceWith: { $mergeObjects: ['$$ROOT', { seen: true }] } }
		];
		const tree = parseUpdate(pipeline);

		assert.ok(isSameClause(serialize(tree), pipeline));
		assert.deepEqual(serialize(canonical(tree)), pipeline);
		assert.deepEqual(writes(tree).map(({ kind, path }) => [kind, path.raw]), [['stores', 'meta.at'], ['stores', 'status'], ['stores', 'total'], ['removes', 'draft'], ['removes', 'notes'], ['stores', ''], ['stores', '']]);
		assert.deepEqual(storedValues(tree).map(({ kind, path }) => [kind, path.raw]), [['expression', 'meta.at'], ['given', 'status'], ['expression', 'total'], ['expression', ''], ['given', 'seen']]);
	});

	it('refuses a stage an update doesn\'t take, in MongoDB\'s words', () => {
		refuses([{ $match: { a: 1 } }], 'PipelineStage', '$match is not allowed to be used within an update');
		refuses([{ $count: 'n' }], 'PipelineStage', '$group is not allowed to be used within an update');
		refuses([{ $bogus: {} }], 'PipelineStage', 'Unrecognized pipeline stage name: \'$bogus\'');
		refuses([{ $set: { a: { $bogus: 1 } } }], 'UnknownOperator', 'Invalid $set :: caused by :: Unrecognized expression \'$bogus\'');
		refuses([{ $project: {} }], 'InvalidClause', 'Invalid $project :: caused by :: projection specification must have at least one field');
		refuses([{ $set: { a: 1 } }], 'PipelineStage', 'arrayFilters may not be specified for pipeline-style updates', [{ 'e.x': 1 }]);
	});
});

describe('writes() and storedValues()', () => {
	it('names each path in order, a $rename\'s target after its source', () => {
		const tree = parseUpdate({ $rename: { notes: 'remarks', status: 'state' }, $unset: { total: '' } });

		assert.deepEqual(writes(tree).map(({ path }) => path.raw), ['notes', 'remarks', 'status', 'state', 'total']);
	});

	it('says where each stored value comes from', () => {
		const tree = parseUpdate({ $inc: { n: 1 }, $push: { tags: { $each: ['a', 'b'] } }, $rename: { x: 'y' }, $set: { name: 'n' }, $unset: { z: '' } });

		assert.deepEqual(storedValues(tree).map(({ kind, path, value }) => [kind, path.raw, value]), [['computed', 'n', 1], ['given', 'tags', 'a'], ['given', 'tags', 'b'], ['moved', 'y', undefined], ['given', 'name', 'n']]);
	});
});

describe('mapValues() on an update', () => {
	it('maps stored values, whole or below them, $pull operands and array filters', () => {
		const tree = parseUpdate({
			$pull: { members: { userId: 'u' } },
			$push: { orders: { productId: 'p' } },
			$set: { 'lines.$[e].productId': 'q', 'owner': { _id: 'o', name: 'n' } }
		}, { arrayFilters: [{ 'e.productId': 'r' }] });
		const mapped = mapValues(tree, pathMatcher(['lines.productId', 'members.userId', 'orders.productId', 'owner._id']), ({ value }) => (typeof value === 'string' ? value.toUpperCase() : value));

		assert.deepEqual(serialize(mapped), { $pull: { members: { userId: 'U' } }, $push: { orders: { productId: 'P' } }, $set: { 'lines.$[e].productId': 'Q', 'owner': { _id: 'O', name: 'n' } } });
		assert.deepEqual(mapped.form === 'operators' && serializeArrayFilters(mapped.arrayFilters), [{ 'e.productId': 'R' }]);
		assert.equal(mapValues(tree, pathMatcher(['other']), () => 'x'), tree);
	});
});

describe('$meta beside an exclusion in a $project stage', () => {
	it('is taken, as mongod takes it, and writes the field it computes', () => {
		// The second in its own key order, $meta first.
		for (const project of [{ a: 0, b: { $meta: 'textScore' } }, Object.fromEntries([['b', { $meta: 'textScore' }], ['a', 0]])]) {
			const update = parseUpdate([{ $project: project }]);

			assert.deepEqual(writes(update).map(({ kind, path }) => `${kind} ${path.raw}`).sort(), ['removes a', 'stores b']);
		}
		assert.throws(() => parseUpdate([{ $project: { a: 0, b: { $literal: 1 } } }]), { message: /Cannot use expression other than \$meta in exclusion projection/ });
	});
});

describe('a $project stage of _id: 0 and a $meta', () => {
	it('reads as an inclusion in either key order, as mongod runs it; with an exclusion, as an exclusion', () => {
		const written = (project: object) => writes(parseUpdate([{ $project: project }])).map(({ kind, path }) => `${kind} ${path.raw}`).sort();
		const meta = { $meta: 'textScore' };

		assert.deepEqual(written(Object.fromEntries([['_id', 0], ['m', meta]])), ['stores ']);
		assert.deepEqual(written(Object.fromEntries([['m', meta], ['_id', 0]])), ['stores ']);
		// An update keeps _id whatever its $project says, so _id: 0 removes nothing.
		assert.deepEqual(written(Object.fromEntries([['_id', 0], ['m', meta], ['a', 0]])), ['removes a', 'stores m']);
		assert.deepEqual(written({ m: meta }), ['stores ']);
		assert.deepEqual(written({ _id: 0 }), []);
	});
});

describe('an $unset stage of _id', () => {
	it('removes nothing of _id in writes(), as an update keeps it', () => {
		const written = (unset: unknown) => writes(parseUpdate([{ $unset: unset }])).map(({ kind, path }) => `${kind} ${path.raw}`);

		assert.deepEqual(written('_id'), []);
		assert.deepEqual(written(['a', '_id']), ['removes a']);
	});
});
