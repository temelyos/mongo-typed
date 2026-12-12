import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ClauseErrorCode } from '../errors.js';
import type { FilterTree } from '../filter/nodes.js';

import { isSameClause } from '../../testing/index.js';
import { canonical, comparisons, documentValues, equalityPins, mapPaths, mapValues, parseArrayFilters, parseDocument, parseFilter, parseUpdate, pathMatcher, serialize, serializeArrayFilters, storedValues, writes } from '../index.js';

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
		refuses({ $set: { _id: { $gt: 1 } } }, 'OperatorSegment', '_id fields may not contain \'$\'-prefixed fields: $gt is not valid for storage.');
		refuses({ $setOnInsert: { '_id.x': [{ $gt: 1 }] } }, 'OperatorSegment');
		refuses({ $push: { '_id.k': { $each: [{ $gt: 1 }] } } }, 'OperatorSegment');
		refuses({ $push: { _id: 1 } }, 'InvalidClause', 'After applying the update to the document, the field \'_id\' was found to be an array or array descendant.');
		assert.throws(() => parseUpdate({ $addToSet: { _id: { $each: [[1]] } } }), { code: 'InvalidClause', message: 'After applying the update to the document, the field \'_id\' was found to be an array or array descendant.', path: '_id.$each.0' });
		assert.ok(parseUpdate({ $push: { '_id.k': [1] }, $set: { '_id.j': [1], '_id.r': /x/ } }), 'a list or a regex below the _id is stored');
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

describe('the row an update stores', () => {
	it('holds a value mapped into the _id whole to the parse\'s rules, a pipeline\'s constants too', () => {
		const update = parseUpdate({ $set: { _id: JSON.parse('{"x": 1, "$ref": "c", "$id": 1}') } });

		assert.throws(() => mapValues(update, path => path.raw === '_id.$ref', () => 5), { code: 'OperatorSegment', path: '_id.$ref' });
		assert.throws(() => mapValues(update, path => path.raw === '_id.$id', () => ({ $y: 1 })), { code: 'OperatorSegment', path: '_id.$id.$y' }, 'an update holds the $id to the rule');
		assert.throws(() => mapValues(parseUpdate([{ $set: { _id: { $literal: JSON.parse('{"$ref": "c", "$id": 1, "x": 1}') } } }]), path => path.raw === '_id.$ref', () => 5), { code: 'OperatorSegment' });
		refuses({ $setOnInsert: { _id: [1] } }, 'InvalidClause', 'The \'_id\' value cannot be of type array');
		assert.throws(() => parseUpdate([{ $set: { _id: { $literal: /x/ } } }]), { code: 'InvalidClause' });
		assert.throws(() => equalityPins(parseFilter({ _id: { $eq: [1] } }), 'mongoSeed'), { code: 'InvalidClause' });
	});

	it('moves an array filter\'s element filter of DBRef keys with its list, whatever the rename', () => {
		const update = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ e: { $elemMatch: JSON.parse('{"$ref": "c", "x": 1}') } }] });
		const written = (renames: { from: string, to: string }[]) => {
			const moved = mapPaths(update, renames);

			return [serialize(moved), moved.form === 'operators' ? serializeArrayFilters(moved.arrayFilters) : []];
		};

		assert.ok(isSameClause(written([{ from: 'zz', to: 'ww' }]), [{ $set: { 'xs.$[e].v': 1 } }, [{ e: { $elemMatch: JSON.parse('{"$ref": "c", "x": 1}') } }]]));
		assert.ok(isSameClause(written([{ from: 'xs', to: 'ys' }]), [{ $set: { 'ys.$[e].v': 1 } }, [{ e: { $elemMatch: JSON.parse('{"$ref": "c", "x": 1}') } }]]));
		assert.ok(isSameClause(written([{ from: 'xs.x', to: 'xs.y' }]), [{ $set: { 'xs.$[e].v': 1 } }, [{ e: { $elemMatch: JSON.parse('{"$ref": "c", "y": 1}') } }]]));
	});

	it('reads a moved element\'s fields by the schema below the list where it lands: $pull\'s, an array filter\'s, a DBRef\'s', () => {
		// xs.k, xs.m and ys.k are lists of DBRefs; ys.m and the row's own e.m lists of other documents.
		const refs = new Set(['xs.k', 'xs.m', 'ys.k']);
		const resolve = (prefix: readonly string[], text: string) => {
			const [top, list] = prefix;
			const isDeclared = top === undefined || (['e', 'xs', 'ys'].includes(top) && (list === undefined || (refs.has(`${top}.${list}`) ? text === '$ref' || text === '$id' : text === 'y')));

			return { isDeclared, kind: 'field' as const };
		};
		const declared = (tree: ReturnType<typeof parseUpdate>) => {
			const found: [string, boolean | undefined][] = [];
			const visit = (filter: FilterTree, base: string): void => {
				for (const clause of filter.clauses) {
					if (clause.kind !== 'field') continue;
					found.push([`${base}${clause.path.raw}`, clause.path.isDeclared]);
					if (clause.condition.kind !== 'operators') continue;
					for (const op of clause.condition.ops) if (op.op === '$elemMatch' && op.match.kind === 'filter') visit(op.match.filter, `${base}${clause.path.raw}.`);
				}
			};

			if (tree.form !== 'operators') return found;
			for (const node of tree.arrayFilters) if (!('kind' in node)) visit(node.filter, 'arrayFilter ');
			for (const { entries } of tree.clauses) for (const entry of entries) if (entry.op === '$pull' && entry.match.kind === 'filter') visit(entry.match.filter, `${entry.path.raw}: `);

			return found;
		};
		const pull = parseUpdate({ $pull: { xs: { k: { $elemMatch: JSON.parse('{"$ref": "c"}') } } } }, { resolve });
		const filtered = parseUpdate({ $set: { 'xs.$[e].v': 1 } }, { arrayFilters: [{ 'e.k': { $elemMatch: JSON.parse('{"$ref": "c"}') } }], resolve });

		assert.deepEqual(declared(mapPaths(pull, [{ from: 'xs.k', to: 'xs.m' }])), [['xs: m', true], ['xs: m.$ref', true]]);
		assert.deepEqual(declared(mapPaths(pull, [{ from: 'xs', to: 'ys' }])), [['ys: k', true], ['ys: k.$ref', true]]);
		assert.deepEqual(declared(mapPaths(filtered, [{ from: 'xs.k', to: 'xs.m' }])), [['arrayFilter e.m', true], ['arrayFilter e.m.$ref', true]]);
	});

	it('reads a $pull object as a condition on the element only when led by one, as mongod does', () => {
		refuses({ $pull: { a: { $not: { $gt: 1 } } } }, 'UnknownOperator', 'unknown top level operator: $not');
		refuses({ $pull: { a: { $maxDistance: 1 } } }, 'UnknownOperator', 'unknown top level operator: $maxDistance');
		refuses({ $pull: { a: { $where: 'true' } } }, 'InvalidClause', '$where is not allowed in this context');
		assert.ok(parseUpdate({ $pull: { a: { $gt: 1, $not: { $gt: 5 } } } }), 'led by $gt, $not is its condition');
		assert.ok(parseUpdate({ $pull: { a: { $sampleRate: 0.5 } } }));
	});

	it('holds no $ key in its _id, a DBRef there as mongod stores one: $ref, then $id, then $db, strings', () => {
		for (const value of [JSON.parse('{"$id": 1, "$ref": "c"}'), JSON.parse('{"$ref": 1, "$id": 1}'), JSON.parse('{"$ref": "c", "$id": 1, "$db": 5}'), JSON.parse('{"$ref": "c", "$id": {"$x": 1}}'), JSON.parse('{"$ref": "c", "$id": 1, "$x": 1}')]) {
			assert.throws(() => parseUpdate({ $set: { _id: value } }), { code: 'OperatorSegment' }, JSON.stringify(value));
		}
		assert.ok(parseUpdate({ $set: { _id: JSON.parse('{"$ref": "c", "$id": 1, "$db": "d"}') } }));
		assert.ok(parseDocument({ _id: JSON.parse('{"$ref": "c", "$id": {"$x": 1}}') }), 'an insert stores any $id');
		assert.throws(() => parseDocument({ _id: JSON.parse('{"$id": 1, "$ref": "c"}') }), { code: 'OperatorSegment', path: '_id.$id' });
	});

	it('holds no $ key in its _id, nor a field of the row of an unsafe or $ name, where a pipeline\'s constant writes them', () => {
		for (const pipeline of [
			[{ $replaceWith: { $literal: { _id: { $x: 1 } } } }],
			[{ $set: { _id: { $literal: { $x: 1 } } } }],
			[{ $replaceWith: { _id: { $literal: { k: { $x: 1 } } } } }],
			[{ $replaceWith: { $literal: { $x: 1 } } }],
			[{ $replaceRoot: { newRoot: { $mergeObjects: [{ $literal: { constructor: 1 } }, '$$ROOT'] } } }]
		]) {
			assert.throws(() => parseUpdate(pipeline), { code: /^(OperatorSegment|UnsafeKey)$/ }, JSON.stringify(pipeline));
		}
		assert.throws(() => parseUpdate([{ $replaceRoot: { newRoot: { $literal: { constructor: 1 } } } }]), { code: 'UnsafeKey', path: '0.$replaceRoot.newRoot.constructor' });
		assert.ok(parseUpdate([{ $replaceWith: { $literal: { a: { $x: 1, constructor: 1 } } } }]));
		assert.throws(() => mapValues(parseUpdate([{ $set: { _id: 1 } }]), pathMatcher(['_id']), () => ({ $x: 1 })), { code: 'OperatorSegment', path: '_id.$x' });
	});

	it('reads $addToSet as modifiers only when $each comes first, $push whenever it holds $each', () => {
		const update = JSON.parse('{"$addToSet": {"a": {"x": 1, "$each": [5]}}}');

		assert.ok(isSameClause(serialize(parseUpdate(update)), update));
		refuses(JSON.parse('{"$addToSet": {"a": {"$each": [5], "x": 1}}}'), 'InvalidOperand', 'Found unexpected fields after $each in $addToSet: { $each: [ 5 ], x: 1 }');
		refuses(JSON.parse('{"$push": {"a": {"x": 1, "$each": [5]}}}'), 'InvalidOperand', 'Unrecognized clause in $push: x');

		const one = parseUpdate({ $addToSet: { a: 1 } });

		assert.ok(isSameClause(serialize(mapValues(one, pathMatcher(['a']), () => JSON.parse('{"x": 1, "$each": [5]}'))), update));
		assert.deepEqual(serialize(mapValues(one, pathMatcher(['a']), () => ({ $each: [5] }))), { $addToSet: { a: { $each: [{ $each: [5] }] } } });
	});

	it('refuses the array filters\' own faults before the statement\'s, as mongod reads them first', () => {
		refuses({ $set: { 'a.$[Bad]': 1 } }, 'UnknownOperator', 'unknown operator: $foo', [{ 'e.x': { $foo: 1 } }]);
		refuses({ $foo: { a: 1 } }, 'DuplicateArrayFilter', undefined, [{ 'e.x': 1 }, { 'e.y': 1 }]);
		refuses({ $set: { 'a.$[e]': 1 }, b: 1 }, 'InvalidIdentifier', undefined, [{ 'E.x': 1 }]);
		refuses({}, 'InvalidClause', 'Each array filter must be an object', [1]);
		refuses({ $set: { 'a.$[f]': 1 } }, 'MissingArrayFilter', undefined, [{ 'e.x': 1 }]);
	});

	it('refuses arrayFilters that is no list as parseArrayFilters does, after the statement\'s shape and before the rest, in the driver\'s order', () => {
		for (const [arrayFilters, type] of [[{ e: 1 }, 'object'], [{}, 'object'], [{ 0: { e: 1 }, length: 1 }, 'object'], [{ length: 2 }, 'object'], ['e', 'string'], [1, 'int'], [1.5, 'double'], [true, 'bool']] as const) {
			const refusal = { code: 'InvalidClause', message: `arrayFilters must be a list, got ${type}`, path: 'arrayFilters' };

			for (const update of [{ $set: { 'a.$[e]': 1 } }, { $set: { a: 1 } }, [{ $set: { a: 1 } }], { $foo: { a: 1 } }, {}]) {
				assert.throws(() => parseUpdate(update, { arrayFilters: arrayFilters as never }), refusal, JSON.stringify([update, arrayFilters]));
			}
			assert.throws(() => parseArrayFilters(arrayFilters), refusal);
		}
		// The driver writes `u` before `arrayFilters`, and mongod checks them in that order (FailedToParse, not
		// TypeMismatch). The probes compare only accepted or refused, so the order is pinned here.
		assert.throws(() => parseUpdate(5, { arrayFilters: { e: 1 } as never }), { code: 'InvalidClause', message: 'An update must be an object of operators or a pipeline, got int', path: '' });
	});

	it('reads null arrayFilters as none, as mongod does', () => {
		assert.doesNotThrow(() => parseUpdate({ $set: { a: 1 } }, { arrayFilters: null as never }));
		assert.doesNotThrow(() => parseUpdate([{ $set: { a: 1 } }], { arrayFilters: null as never }));
		refuses({ $set: { 'a.$[e]': 1 } }, 'MissingArrayFilter', 'No array filter found for identifier \'e\' in path \'a.$[e]\'', null as never);
	});
});

describe('keys in stored values', () => {
	const raw = () => JSON.parse('{"$set": {"typeData": {"constructor": "Acme", "$budget": "50000", "__proto__": {"x": 1}}, "_id": {"prototype": 1}}, "$setOnInsert": {"a": [{"$b": 1}]}, "$push": {"p": {"$x": 1}, "q": {"$each": [{"$each": [1]}]}}, "$addToSet": {"s": {"prototype": {"$ref": "c", "$id": 1, "$y": 1}}}, "$max": {"m": {"$z": 1}}, "$pull": {"r": {"$eq": {"$w": 1}}}, "$pullAll": {"t": [{"$v": 1}]}, "$unset": {"u": {"$u": 1}}}');

	it('are data, kept as given, own keys and all', () => {
		const update = raw();
		const tree = parseUpdate(update);
		const written = serialize(tree) as { $set: { typeData: object } };

		assert.ok(isSameClause(written, update));
		assert.ok(Object.hasOwn(written.$set.typeData, '__proto__'));
		assert.equal(Object.getPrototypeOf(written.$set.typeData), Object.prototype);
		assert.ok(isSameClause(serialize(canonical(tree)), update));
		assert.deepEqual(storedValues(tree, { expand: pathMatcher(['typeData'], { relation: 'within' }) }).filter(({ path }) => path.raw.startsWith('typeData')).map(({ path }) => path.raw), ['typeData', 'typeData.constructor', 'typeData.$budget', 'typeData.__proto__', 'typeData.__proto__.x']);
	});

	it('come back from the queries as valueKey segments where no path could name them, and match no path', () => {
		const value = JSON.parse('{"$x": 1, "k.j": 2, "__proto__": {"$[]": 3}, "n": 4, "0": 5, "": 6}');
		const within = pathMatcher(['a'], { relation: 'within' });
		const found = storedValues(parseUpdate({ $set: { a: value } }), { expand: within }).map(({ path }) => [path.raw, path.segments.at(-1)!.kind]);

		assert.deepEqual(found, [['a', 'field'], ['a.0', 'key'], ['a.$x', 'valueKey'], ['a.k.j', 'valueKey'], ['a.__proto__', 'valueKey'], ['a.__proto__.$[]', 'valueKey'], ['a.n', 'field'], ['a.', 'valueKey']]);
		assert.deepEqual(comparisons(parseFilter({ a: { $eq: value } }), undefined, { expand: within }).map(({ path }) => path.segments.at(-1)!.kind), found.map(([, kind]) => kind));
		assert.deepEqual(storedValues(parseUpdate({ $set: { a: value } }), { expand: pathMatcher(['a.k.j', 'a.n']) }).map(({ path }) => path.raw), ['a', 'a.n'], 'a parsed path names none of them');
		assert.deepEqual(documentValues(parseDocument({ 'a.b': 1, 'c': value })).filter(({ path }) => path.segments.at(-1)!.kind === 'valueKey').map(({ path }) => path.raw), ['a.b', 'c.$x', 'c.k.j', 'c.__proto__', 'c.__proto__.$[]', 'c.']);
	});

	it('map without touching a prototype, and stay values', () => {
		const tree = parseUpdate(raw());
		const proto = JSON.parse('{"__proto__": {"polluted": 1}}');
		const mapped = serialize(mapValues(tree, path => path.raw === 'typeData.__proto__.x' || path.raw === 'p', ({ path }) => (path.raw === 'p' ? { $each: [1] } : proto))) as { $push: Record<string, unknown>, $set: { typeData: Record<string, Record<string, object>> } };

		assert.ok(Object.hasOwn(mapped.$set.typeData, '__proto__'));
		assert.ok(Object.hasOwn(mapped.$set.typeData['__proto__']!['x']!, '__proto__'));
		assert.equal(Object.getPrototypeOf(mapped.$set.typeData), Object.prototype);
		assert.equal(Object.getPrototypeOf(mapped.$set.typeData['__proto__']!['x']), Object.prototype);
		assert.equal(({} as { polluted?: unknown }).polluted, undefined);
		assert.deepEqual(mapped.$push['p'], { $each: [{ $each: [1] }] }, 'a value holding $each pushed as one element of $each');
		assert.throws(() => mapValues(tree, path => path.raw === '_id.prototype', () => ({ $b: 1 })), { code: 'OperatorSegment', path: '_id.prototype.$b' });
	});

	it('go back in $literal where a pipeline\'s constant would read as an expression', () => {
		const pipeline = parseUpdate([{ $set: { a: 'x' } }]);

		assert.deepEqual(serialize(mapValues(pipeline, pathMatcher(['a']), () => ({ constructor: 1 }))), [{ $set: { a: { $literal: { constructor: 1 } } } }]);
		assert.deepEqual(serialize(mapValues(pipeline, pathMatcher(['a']), () => ({ $b: 1 }))), [{ $set: { a: { $literal: { $b: 1 } } } }]);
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

describe('parseUpdate() at scale', () => {
	const segmentCount = 200_000;

	/** `$set` of paths `depth` segments deep under one shared prefix, `segmentCount` segments in all. */
	const deepSet = (depth: number) => {
		const prefix = Array.from({ length: depth - 1 }, (_, index) => `s${index}`).join('.');

		return { $set: Object.fromEntries(Array.from({ length: segmentCount / depth }, (_, index) => [`${prefix}.f${index}`, index])) };
	};
	/** The least time per segment over a few parses: a ratio of two of these flakes less than a time does. */
	const timePerSegment = (depth: number) => {
		let least = Infinity;

		for (let run = 0; run < 5; run++) {
			const update = deepSet(depth);
			const started = performance.now();

			parseUpdate(update);
			least = Math.min(least, performance.now() - started);
		}

		return least / segmentCount;
	};

	it('reads a deep path for no more per segment than a shallow one', () => {
		const shallow = timePerSegment(10);
		const deep = timePerSegment(250);

		// A conflict check costing depth squared per path puts deep at about 4 times shallow.
		assert.ok(deep < shallow * 2, `${(deep * 1e6).toFixed(0)}ns per segment 250 deep, ${(shallow * 1e6).toFixed(0)}ns 10 deep`);
	});

	it('refuses a conflict deep in a long path at the same place', () => {
		const prefix = Array.from({ length: 200 }, (_, index) => `s${index}`).join('.');

		// eslint-disable-next-line perfectionist/sort-objects -- The later path is the one named: the order is what is tested.
		refuses({ $set: { [`${prefix}.list.$[].a`]: 1, [`${prefix}.list.0.b`]: 2 } }, 'PathConflict', `Updating the path '${prefix}.list.0.b' would create a conflict at '${prefix}.list'`);
		// eslint-disable-next-line perfectionist/sort-objects -- The later path is the one named: the order is what is tested.
		refuses({ $set: { [`${prefix}.a`]: 1 }, $inc: { [`${prefix}.a.b.c`]: 2 } }, 'PathConflict', `Updating the path '${prefix}.a.b.c' would create a conflict at '${prefix}.a'`);
		refuses({ $set: { [`${prefix}.a.b.c`]: 1 }, $unset: { [`${prefix}.a`]: '' } }, 'PathConflict', `Updating the path '${prefix}.a' would create a conflict at '${prefix}.a'`);
	});
});
