import * as fc from 'fast-check';

import type { ClauseErrorCode } from '../clauses/errors.js';
import type { ArgKind, ExprOperatorSpec } from '../clauses/operators/expression.js';
import type { PathSpace } from '../clauses/path-space.js';

import { EXPR_META_KEYWORDS, EXPR_OPERATORS, ExprOperatorName } from '../clauses/operators/expression.js';
import { META_KEYWORDS } from '../clauses/operators/projection.js';
import { defineField, isPlainObject } from '../clauses/shared/objects.js';
import { isRegex } from '../clauses/shared/values.js';
import { optionalList } from '../clauses/shared/walk.js';
import { bsonStandIn } from './bson.js';
import { INVALID_SEEDS, VALID_SEEDS } from './seeds.js';

/**
 * What every arbitrary takes: a model's own paths in place of generic ones, and values in place of the generic ones.
 * `paths` that is no list is a `TypeError`; `null` reads as none.
 */
export interface ArbitraryOptions {
	paths?: PathSpace,
	values?: fc.Arbitrary<unknown>
}

/** A clause and the grammar it is read in. */
export type Grammar = 'document' | 'expression' | 'filter' | 'projection' | 'update';

/** A clause a parse must refuse, and the code it refuses it with. */
export interface InvalidClause {
	arrayFilters?: readonly unknown[],
	code: ClauseErrorCode,
	grammar: Grammar,
	raw: unknown
}

/** An update and the array filters it is sent with. */
export interface UpdateCase {
	arrayFilters?: readonly object[],
	update: object | readonly object[]
}

const FIELD_NAMES = ['_id', 'amount', 'code', 'lines', 'name', 'notes', 'owner', 'qty', 'sku', 'status', 'tags', 'total'] as const;

const field = fc.constantFrom(...FIELD_NAMES);

/** The keys of a value: fields, digits, unicode and empty, which a document may hold. */
const valueKey = fc.oneof({ arbitrary: field, weight: 6 }, { arbitrary: fc.constantFrom('0', '12', 'été', 'ключ', ''), weight: 1 });

const hexId = fc.stringMatching(/^[0-9a-f]{24}$/);

/** Scalars and BSON values: strings (24-hex ids among them), numbers (doubles, `-0`, `NaN`), booleans, `null`, `undefined`, dates. */
const scalar: fc.Arbitrary<unknown> = fc.oneof(
	{ arbitrary: fc.string({ maxLength: 6 }).filter(text => !text.startsWith('$')), weight: 4 },
	{ arbitrary: fc.integer({ max: 100, min: -100 }), weight: 3 },
	{ arbitrary: fc.oneof(fc.double({ max: 1e6, min: -1e6 }), fc.constantFrom(-0, Number.NaN, 0.5)), weight: 1 },
	{ arbitrary: fc.boolean(), weight: 1 },
	{ arbitrary: fc.constantFrom(null, undefined, ''), weight: 1 },
	{ arbitrary: fc.date({ max: new Date('2030-01-01'), min: new Date('2000-01-01'), noInvalidDate: true }), weight: 1 },
	{ arbitrary: hexId, weight: 1 },
	{
		arbitrary: fc.oneof(
			hexId.map(id => bsonStandIn('ObjectId', id)),
			fc.integer({ max: 1000, min: -1000 }).map(number => bsonStandIn('Long', String(number))),
			fc.constantFrom('1', '1.0', '-2.5').map(text => bsonStandIn('Decimal128', text)),
			fc.constantFrom('AQI=', 'aGk=').map(text => bsonStandIn('Binary', text))
		),
		weight: 1
	}
);

/** A value a clause stores or compares whole: scalars, and objects (some of no prototype) and lists of them. */
export const arbValue: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>(tie => ({
	value: fc.oneof(
		{ depthSize: 'small', maxDepth: 2 },
		{ arbitrary: scalar, weight: 5 },
		{ arbitrary: fc.array(tie('value'), { maxLength: 3 }), weight: 1 },
		{ arbitrary: fc.dictionary(valueKey, tie('value'), { maxKeys: 3 }), weight: 1 }
	)
})).value;

/**
 * Keys mongod stores inside a value that a path can't name or that read as something else elsewhere: `$`-prefixed
 * (operator, modifier, internal and DBRef names among them), `__proto__`, `constructor`, `prototype`, dotted,
 * positional and empty; and `_id`, which a value may hold below a row's own.
 */
const keyedKey = fc.oneof(
	{ arbitrary: fc.constantFrom('$x', '$gt', '$eq', '$in', '$each', '$elemMatch', '$regex', '$set', '$literal', '$where', '$ref', '$id', '$db', '$', '$[]', '$[e]', '$.a', '$_internalExprEq', '$_internalFoo', '__proto__', 'constructor', 'prototype', 'a.b', 'a.$', ''), weight: 3 },
	{ arbitrary: fc.constantFrom('k', 'name', '0', '_id'), weight: 1 }
);

const keyedScalar = fc.oneof(fc.integer({ max: 9, min: -9 }), fc.string({ maxLength: 3 }).filter(text => !text.startsWith('$')), fc.boolean(), fc.constant(null));

/**
 * A value whose objects hold the keys mongod stores in a value and a path can't name (see `keyedKey`), each an own data
 * property, `__proto__` included. Opt in through `values`, or place it where a clause holds a value: `arbValue`, the
 * default, holds none of them.
 */
export const arbKeyedValue: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>(tie => ({
	value: fc.oneof(
		{ depthSize: 'small', maxDepth: 2 },
		{ arbitrary: keyedScalar, weight: 3 },
		{ arbitrary: fc.array(tie('value'), { maxLength: 2 }), weight: 1 },
		{
			arbitrary: fc.uniqueArray(fc.tuple(keyedKey, tie('value')), { maxLength: 3, minLength: 1, selector: ([key]) => key }).map((entries) => {
				const object: Record<string, unknown> = {};

				for (const [key, item] of entries) defineField(object, key, item);

				return object;
			}),
			weight: 3
		}
	)
})).value;

/** The argument a named-argument operator takes, of `kind`, drawn valid. */
function arbArg(kind: ArgKind, inner: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> {
	switch (kind) {
		case 'approximate': return fc.constant('approximate');
		case 'branches': return fc.array(fc.tuple(inner, inner).map(([when, then]) => ({ case: when, then })), { maxLength: 2, minLength: 1 });
		case 'code': return fc.constant('function () { return 1; }');
		case 'expr': return inner;
		case 'exprList':
		case 'exprs':
			return fc.array(inner, { maxLength: 2 });
		case 'fieldName': return field;
		case 'js': return fc.constant('js');
		case 'literal': return fc.constantFrom(true, 1, 'x');
		case 'probabilities': return fc.array(fc.double({ max: 1, min: 0, noNaN: true }), { maxLength: 2, minLength: 1 });
		case 'sortSpec': return fc.oneof(fc.constantFrom(1, -1), fc.dictionary(field, fc.constantFrom(1, -1), { maxKeys: 2, minKeys: 1 }));
		case 'variable': return fc.constantFrom('item', 'line');
		case 'vars': return fc.dictionary(fc.constantFrom('cost', 'rate'), inner, { maxKeys: 2 });
	}
}

/** A field's condition: a value, or operators in forms mongod takes. */
function arbCondition(element: fc.Arbitrary<Record<string, unknown>>, values: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> {
	const nonRegex = values.filter(value => !(value instanceof RegExp));
	const operators: fc.Arbitrary<[string, unknown][]>[] = [
		fc.tuple(fc.constantFrom('$eq', '$ne', '$gt', '$gte', '$lt', '$lte'), nonRegex).map(entry => [entry]),
		fc.tuple(fc.constantFrom('$in', '$nin'), fc.array(fc.oneof(scalar, fc.constant(/^a/i)), { maxLength: 3 })).map(entry => [entry]),
		fc.tuple(fc.constant('$all'), fc.oneof(fc.array(scalar, { maxLength: 2 }), fc.array(fc.constant({ $elemMatch: { $gt: 1 } }), { maxLength: 2, minLength: 1 }))).map(entry => [entry]),
		fc.tuple(fc.constant('$exists'), fc.boolean()).map(entry => [entry]),
		fc.tuple(fc.constant('$type'), fc.constantFrom('string', 'array', 2, ['int', 'long'])).map(entry => [entry]),
		fc.tuple(fc.constantFrom('^a', 'b$'), fc.constantFrom(undefined, 'i', 'mx')).map(([regex, flags]) => (flags === undefined ? [['$regex', regex]] : [['$regex', regex], ['$options', flags]])),
		fc.tuple(fc.constant('$size'), fc.nat(3)).map(entry => [entry]),
		fc.tuple(fc.constant('$mod'), fc.constant([2, 0])).map(entry => [entry]),
		fc.tuple(fc.constantFrom('$bitsAllClear', '$bitsAllSet', '$bitsAnyClear', '$bitsAnySet'), fc.constantFrom(1, [1, 5])).map(entry => [entry]),
		fc.tuple(fc.constant('$not'), fc.oneof(fc.constant({ $gt: 1 }), fc.constant(/x/))).map(entry => [entry]),
		fc.tuple(fc.constant('$elemMatch'), fc.oneof(element, fc.constant({ $gte: 1, $lt: 5 }))).map(entry => [entry])
	];
	const operatorObject = fc.uniqueArray(fc.oneof(...operators), { maxLength: 2, minLength: 1, selector: entries => entries[0]![0] })
		.map(groups => Object.fromEntries(groups.flat()))
		.filter(condition => !('$options' in condition) || '$regex' in condition);
	const geo = fc.constantFrom({ $geoWithin: { $box: [[0, 0], [1, 1]] } }, { $geoIntersects: { $geometry: { coordinates: [1, 2], type: 'Point' } } });
	// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
	const dbRef = fc.string({ maxLength: 4 }).map(id => ({ $ref: 'users', $id: id }));

	return fc.oneof({ arbitrary: values, weight: 3 }, { arbitrary: fc.constant(/^a/), weight: 1 }, { arbitrary: operatorObject, weight: 4 }, { arbitrary: geo, weight: 1 }, { arbitrary: dbRef, weight: 1 });
}

/** A document to insert: nested objects and lists, with digit, unicode and empty keys and no-prototype objects. */
export function arbDocument(options: ArbitraryOptions = {}): fc.Arbitrary<Record<string, unknown>> {
	const values = options.values ?? arbValue;
	const space = optionalList(options.paths, { caller: 'arbDocument', name: 'paths' });
	const keys = space ? fc.constantFrom(...space.filter(({ path }) => !path.includes('.')).map(({ path }) => path), ...FIELD_NAMES.slice(1)) : valueKey.filter(key => key !== '_id');

	return fc.dictionary(keys, values, { maxKeys: 4 });
}

/** An aggregation expression, drawn from every operator of `EXPR_OPERATORS` by its shape, with scopes, `$getField`, `$$ROOT` and bound variables. */
export function arbExpression(options: ArbitraryOptions & { maxDepth?: number } = {}): fc.Arbitrary<unknown> {
	const maxDepth = options.maxDepth ?? 3;
	const operators = Object.keys(EXPR_OPERATORS) as ExprOperatorName[];
	const paths = fieldPath(optionalList(options.paths, { caller: 'arbExpression', name: 'paths' }));
	const leaf = fc.oneof(
		paths.map(path => `$${path}`),
		fc.constantFrom('$$ROOT', '$$CURRENT.total', '$$NOW', '$$REMOVE', '$$ROOT.owner.name'),
		(options.values ?? scalar).filter(value => typeof value !== 'string' || !value.startsWith('$')),
		fc.constant({ $literal: '$notAField' })
	);
	const build = (depth: number): fc.Arbitrary<unknown> => {
		if (depth >= maxDepth) return leaf;

		const inner = build(depth + 1);
		const operator = fc.constantFrom(...operators).chain(op => operand(op, inner).map(value => ({ [op]: value })));
		const scoped = fc.oneof(
			fc.tuple(fc.constantFrom('cost', 'line'), inner, inner).map(([name, value, body]) => ({ $let: { in: { $concat: [`$$${name}`, body] }, vars: { [name]: value } } })),
			fc.tuple(paths, inner).map(([path, body]) => ({ $map: { as: 'line', in: { $add: ['$$line.qty', body] }, input: `$${path}` } })),
			fc.tuple(paths, inner).map(([path, body]) => ({ $filter: { cond: { $gt: ['$$this.qty', body] }, input: `$${path}` } })),
			fc.tuple(field, inner).map(([name, input]) => ({ $getField: { field: name, input } }))
		);
		const document = fc.dictionary(field, inner, { maxKeys: 2, minKeys: 1 });

		return fc.oneof({ arbitrary: leaf, weight: 2 }, { arbitrary: operator, weight: 3 }, { arbitrary: scoped, weight: 1 }, { arbitrary: document, weight: 1 }, { arbitrary: fc.array(inner, { maxLength: 2 }), weight: 1 });
	};

	return build(0);
}

/**
 * A filter: logical operators and nesting, dotted paths, every field operator in a form mongod takes, `$expr`, the
 * evaluation operators, geospatial operators and DBRefs; seeded with the forms parsers got wrong.
 */
export function arbFilter(options: ArbitraryOptions & { maxDepth?: number } = {}): fc.Arbitrary<Record<string, unknown>> {
	const maxDepth = options.maxDepth ?? 2;
	const paths = fieldPath(optionalList(options.paths, { caller: 'arbFilter', name: 'paths' }));
	const values = options.values ?? arbValue;
	const build = (depth: number): fc.Arbitrary<Record<string, unknown>> => {
		const condition = arbCondition(depth < maxDepth ? build(depth + 1) : fc.constant({ name: 'x' }), values);
		const fieldEntry = fc.tuple(paths, condition);
		const topLevel: fc.Arbitrary<[string, unknown]>[] = [fc.tuple(fc.constant('$comment'), fc.string({ maxLength: 4 }))];

		if (depth === 0) {
			topLevel.push(
				fc.tuple(fc.constant('$expr'), arbExpression({ ...options, maxDepth: 2 })),
				fc.tuple(fc.constant('$where'), fc.constant('this.total > 1')),
				fc.tuple(fc.constant('$jsonSchema'), fc.constant({ required: ['name'] })),
				fc.tuple(fc.constant('$sampleRate'), fc.double({ max: 1, min: 0, noNaN: true }))
			);
		}
		if (depth < maxDepth) {
			topLevel.push(fc.tuple(fc.constantFrom('$and', '$or', '$nor'), fc.array(build(depth + 1), { maxLength: 2, minLength: 1 })));
		}

		return fc.uniqueArray(fc.oneof({ arbitrary: fieldEntry, weight: 4 }, { arbitrary: fc.oneof(...topLevel), weight: 1 }), { maxLength: 3, selector: ([key]) => key })
			.map(entries => Object.fromEntries(entries));
	};
	const near = fc.tuple(build(1), fc.constantFrom({ loc: { $maxDistance: 10, $near: { $geometry: { coordinates: [1, 2], type: 'Point' } } } }, { $text: { $search: 'x' } }))
		.map(([filter, extra]) => ({ ...filter, ...extra }));

	return fc.oneof(
		{ arbitrary: build(0), weight: 9 },
		{ arbitrary: near, weight: 1 },
		{ arbitrary: fc.constantFrom(...VALID_SEEDS.filter(seed => seed.grammar === 'filter').map(seed => seed.raw as Record<string, unknown>)), weight: 1 }
	);
}

/** A clause a parse must refuse, with the code: generated invalid forms and the seeded ones. */
export function arbInvalid(): fc.Arbitrary<InvalidClause> {
	const path = fieldPath();
	const mixed = fc.tuple(path, field, scalar).map(([at, key, value]): InvalidClause => ({ code: 'MixedOperators', grammar: 'filter', raw: { [at]: { $eq: value, [key]: value } } }));
	const unknown = fc.tuple(path, fc.constantFrom('$like', '$contains', '$between', '$match')).map(([at, op]): InvalidClause => ({ code: 'UnknownOperator', grammar: 'filter', raw: { [at]: { [op]: 1 } } }));
	const unsafe = fc.constantFrom('__proto__', 'constructor', 'prototype').map((key): InvalidClause => ({ code: 'UnsafeKey', grammar: 'filter', raw: JSON.parse(`{"${key}": 1}`) }));
	const operatorSegment = fc.tuple(field, fc.constantFrom('$where', '$expr', '$x')).map(([at, segment]): InvalidClause => ({ code: 'OperatorSegment', grammar: 'filter', raw: { [`${at}.${segment}`]: 1 } }));
	const positional = fc.tuple(field, fc.constantFrom('$', '$[]', '$[e]')).map(([at, segment]): InvalidClause => ({ code: 'PositionalInFilter', grammar: 'filter', raw: { [`${at}.${segment}.qty`]: 1 } }));
	const operand = fc.constantFrom<InvalidClause>(
		{ code: 'InvalidOperand', grammar: 'filter', raw: { a: { $size: -1 } } },
		{ code: 'InvalidOperand', grammar: 'filter', raw: { a: { $type: 'strung' } } },
		{ code: 'InvalidOperand', grammar: 'filter', raw: { a: { $mod: [0, 1] } } },
		{ code: 'InvalidOperand', grammar: 'filter', raw: { a: { $options: 'i' } } },
		{ code: 'InvalidOperand', grammar: 'filter', raw: { a: { $ne: /a/ } } },
		{ code: 'InvalidOperand', grammar: 'filter', raw: { a: { $all: [1, { $elemMatch: { $gt: 1 } }] } } },
		{ code: 'RefusedPlan', grammar: 'filter', raw: { $and: [{ loc: { $near: [0, 0] } }, { loc: { $near: [0, 0] } }] } },
		{ code: 'InvalidOperand', grammar: 'expression', raw: { $eq: [1] } },
		{ code: 'UndefinedVariable', grammar: 'expression', raw: '$$foo' },
		{ code: 'InvalidVariable', grammar: 'expression', raw: { $let: { in: 1, vars: { Foo: 1 } } } },
		{ code: 'InvalidOperand', grammar: 'update', raw: { $bit: { a: { and: 1.5 } } } },
		{ code: 'InvalidClause', grammar: 'projection', raw: { 'a.$': 1, 'b.$': 1 } },
		{ code: 'NestingDepth', grammar: 'document', raw: nest(181) }
	);
	const conflict = fc.tuple(field, field).map(([at, below]): InvalidClause => ({ code: 'PathConflict', grammar: 'update', raw: { $set: { [at]: 1 }, $setOnInsert: { [`${at}.${below}`]: 2 } } }));
	const unknownUpdate = fc.constantFrom('$assign', '$append').map((op): InvalidClause => ({ code: 'UnknownOperator', grammar: 'update', raw: { [op]: { a: 1 } } }));
	const unknownExpression = fc.constantFrom('$push', '$top', '$bogus', '$rank', '$accumulator', '$sampleRate').map((op): InvalidClause => ({ code: 'UnknownOperator', grammar: 'expression', raw: { [op]: '$a' } }));

	return fc.oneof(mixed, unknown, unsafe, operatorSegment, positional, operand, conflict, unknownUpdate, unknownExpression, fc.constantFrom(...INVALID_SEEDS));
}

/**
 * A dotted path of `grammar`: from `paths` when given (indexes after a list, keys after a record), otherwise fields
 * and digits, and, in an update, positional segments. `edge` mixes in the forms parsers get wrong (`a.`, `.a`, `a.00`,
 * `a.-1`, `__proto__`, `$where`, `$`, very long paths), which a parse may refuse.
 */
export function arbPath(options: ArbitraryOptions & { edge?: boolean, grammar?: 'filter' | 'update' } = {}): fc.Arbitrary<string> {
	const base = fieldPath(optionalList(options.paths, { caller: 'arbPath', name: 'paths' }));
	const positional = options.grammar === 'update'
		? fc.tuple(base, fc.constantFrom('$', '$[]'), field).map(segments => segments.join('.'))
		: base;
	const valid = fc.oneof({ arbitrary: base, weight: 4 }, { arbitrary: positional, weight: 1 });

	if (!options.edge) return valid;

	return fc.oneof(
		{ arbitrary: valid, weight: 4 },
		{ arbitrary: fc.constantFrom('a.', '.a', 'a..b', 'a.00', 'a.-1', '__proto__', 'owner.constructor', 'a.prototype', 'a.$where', '$', 'a.$', 'a.$[]', `a.${'b.'.repeat(200)}c`), weight: 1 }
	);
}

/** A find projection: inclusion or exclusion, with `$slice`, `$meta`, `$elemMatch` and expressions. */
export function arbProjection(options: ArbitraryOptions = {}): fc.Arbitrary<Record<string, unknown>> {
	const included = fc.oneof(
		fc.constantFrom(1, true),
		fc.constantFrom(...META_KEYWORDS).map(keyword => ({ $meta: keyword })),
		fc.oneof(fc.integer({ max: 5, min: -5 }), fc.tuple(fc.integer({ max: 5, min: -5 }), fc.integer({ max: 5, min: 1 }))).map(slice => ({ $slice: slice })),
		fc.constant({ $elemMatch: { qty: { $gt: 1 } } }),
		fc.constant({ $elemMatch: { $gte: 1 } }),
		fc.constant({ $add: ['$total', 1] })
	);
	const excluded = fc.oneof(fc.constantFrom(0, false), fc.integer({ max: 5, min: 1 }).map(slice => ({ $slice: slice })), fc.constant({ $elemMatch: { qty: 1 } }));
	const space = optionalList(options.paths, { caller: 'arbProjection', name: 'paths' });
	const keys = space ? fc.uniqueArray(fc.constantFrom(...space.filter(({ path }) => !path.includes('.')).map(({ path }) => path)), { maxLength: 4, minLength: 1 }) : fc.uniqueArray(field, { maxLength: 4, minLength: 1 });

	return fc.oneof(
		fc.tuple(keys, fc.array(included, { maxLength: 4, minLength: 4 })).map(([names, values]) => Object.fromEntries(names.map((name, index) => [name, values[index]]))),
		fc.tuple(keys, fc.array(excluded, { maxLength: 4, minLength: 4 })).map(([names, values]) => Object.fromEntries(names.map((name, index) => [name, values[index]])))
	);
}

/**
 * An update: every operator, `$each` with its modifiers, `$rename`, positional paths with matching array filters (some
 * in `$or`), and pipelines of `$set`, `$addFields`, `$unset`, `$project` and `$replaceWith`. No two paths conflict.
 */
export function arbUpdate(options: ArbitraryOptions = {}): fc.Arbitrary<UpdateCase> {
	const space = optionalList(options.paths, { caller: 'arbUpdate', name: 'paths' });
	const values = options.values ?? arbValue;
	const operand: Record<string, fc.Arbitrary<unknown>> = {
		$addToSet: fc.oneof(scalar, fc.array(scalar, { maxLength: 2 }).map(each => ({ $each: each }))),
		$bit: fc.constantFrom({ and: 1 }, { or: 2 }, { xor: 3 }, { and: 1, or: 2 }),
		$currentDate: fc.constantFrom(true, { $type: 'date' }, { $type: 'timestamp' }),
		$inc: fc.oneof(fc.integer({ max: 9, min: -9 }), fc.constant(bsonStandIn('Long', '2'))),
		$max: values,
		$min: values,
		$mul: fc.integer({ max: 9, min: -9 }),
		$pop: fc.constantFrom(1, -1, bsonStandIn('Int32', '1')),
		$pull: fc.oneof(scalar, fc.constant({ $gte: 6 }), fc.constant({ qty: { $gt: 1 }, sku: 'a' })),
		$pullAll: fc.array(scalar, { maxLength: 2 }),
		$push: fc.oneof(scalar, fc.tuple(fc.array(scalar, { maxLength: 2 }), fc.nat(3)).map(([each, at]) => ({ $each: each, $position: at, $slice: 5, $sort: 1 }))),
		$set: values,
		$setOnInsert: values,
		$unset: fc.constantFrom('', 1, true)
	};
	const names = fieldPath(space);
	const entry = fc.constantFrom(...Object.keys(operand), '$rename').chain(op => (op === '$rename' ? fc.constant([op, 'renamed'] as const) : operand[op]!.map(value => [op, value] as const)));
	// No row's `_id` is a list or a regex, nor pushed onto: mongod refuses both whatever the row.
	const statedEntry = fc.tuple(names, entry).filter(([name, [op, value]]) => name !== '_id' || isIdOperand(op, value));
	const statement = fc.uniqueArray(statedEntry, { maxLength: 4, minLength: 1, selector: ([name]) => name.split('.')[0]! }).map((entries) => {
		const update: Record<string, Record<string, unknown>> = {};

		for (const [name, [op, value]] of entries) (update[op] ??= {})[name] = op === '$rename' ? `${name.split('.')[0]}Renamed` : value;

		return { update };
	});
	const positional = fc.tuple(arrayPath(space), fc.constantFrom('$', '$[]', '$[e]'), scalar, fc.boolean()).map(([[list, child], segment, value, isOr]): UpdateCase => {
		const update = { $set: { [child === undefined ? `${list}.${segment}` : `${list}.${segment}.${child}`]: value } };

		if (segment !== '$[e]') return { update };

		const element = child === undefined ? 'e' : `e.${child}`;

		return { arrayFilters: [isOr ? { $or: [{ [element]: 'a' }, { [element]: 'b' }] } : { [element]: { $gt: 1 } }], update };
	});
	const expression = arbExpression({ ...options, maxDepth: 2 });
	// A stage reads every segment as a field name: the model's paths, positions left out; no two under one field.
	const stagePath = space ? fieldPath(space).filter(path => !path.split('.').some(segment => /^\d+$/.test(segment))) : field;
	const firstField = (path: string) => path.split('.')[0]!;
	const pipeline = fc.array(fc.oneof(
		fc.uniqueArray(fc.tuple(stagePath, expression).filter(([name, value]) => name !== '_id' || isIdOperand('$set', value)), { maxLength: 3, minLength: 1, selector: ([name]) => firstField(name) }).chain(fields => fc.constantFrom('$set', '$addFields').map(stage => ({ [stage]: Object.fromEntries(fields) }))),
		fc.uniqueArray(stagePath, { maxLength: 2, minLength: 1, selector: firstField }).map(paths => ({ $unset: paths })),
		fc.uniqueArray(stagePath, { maxLength: 3, minLength: 1, selector: firstField }).map(paths => ({ $project: Object.fromEntries(paths.map(path => [path, 1])) })),
		fc.constant({ $replaceWith: { $mergeObjects: ['$$ROOT', { seen: true }] } })
	), { maxLength: 3 }).map((stages): UpdateCase => ({ update: stages }));

	return fc.oneof({ arbitrary: statement, weight: 4 }, { arbitrary: positional, weight: 1 }, { arbitrary: pipeline, weight: 2 }, {
		arbitrary: fc.constantFrom(...VALID_SEEDS.filter(seed => seed.grammar === 'update').map(seed => ({ arrayFilters: seed.arrayFilters, update: seed.raw }) as UpdateCase)),
		weight: 1
	});
}

/**
 * A list's path and, when its elements are documents, a field of theirs, for a positional update: from `space`'s
 * lists when given, otherwise `lines` and its `qty`.
 */
function arrayPath(space?: PathSpace): fc.Arbitrary<readonly [string, string | undefined]> {
	const lists = (space ?? []).filter(({ kind }) => kind === 'array').map(({ path }) => path);

	if (lists.length === 0) return fc.constant(['lines', 'qty'] as const);

	return fc.constantFrom(...lists).chain((list): fc.Arbitrary<readonly [string, string | undefined]> => {
		const children = (space ?? []).filter(({ kind, path }) => kind !== 'array' && path.startsWith(`${list}.`) && !path.slice(list.length + 1).includes('.')).map(({ path }) => path.slice(list.length + 1));

		return children.length > 0 ? fc.constantFrom(...children).map(child => [list, child] as const) : fc.constant([list, undefined] as const);
	});
}

/** Paths from `space` (an index after a list, a key after a record), or generic dotted paths of fields and digits. */
function fieldPath(space?: PathSpace): fc.Arbitrary<string> {
	if (space && space.length > 0) {
		return fc.constantFrom(...space).chain(({ kind, path }) => {
			if (kind === 'array') return fc.oneof(fc.constant(path), fc.nat(3).map(index => `${path}.${index}`));
			if (kind === 'record') return fc.constantFrom('a', 'b2', '2024').map(key => `${path}.${key}`);

			return fc.constant(path);
		});
	}

	return fc.array(fc.oneof({ arbitrary: field, weight: 4 }, { arbitrary: fc.nat(3).map(String), weight: 1 }), { maxLength: 2 })
		.chain(rest => field.map(first => [first, ...rest].join('.')));
}

/** Whether `op` may store `value` at a row's `_id`, by its shape: no push, and no list or regex, in `$literal` or not. */
function isIdOperand(op: string, value: unknown): boolean {
	const stored = isPlainObject(value) && Object.keys(value).length === 1 && '$literal' in value ? value['$literal'] : value;

	return op !== '$push' && op !== '$addToSet' && !Array.isArray(stored) && !isRegex(stored);
}

function nest(depth: number): object {
	let object: object = { a: 1 };

	for (let level = 1; level < depth; level++) object = { a: object };

	return object;
}

/** The operand of `op`, drawn by its shape in `EXPR_OPERATORS`: a list of its arity, named arguments with the required ones, a constant. */
function operand(op: ExprOperatorName, inner: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> {
	const spec: ExprOperatorSpec = EXPR_OPERATORS[op];

	switch (spec.shape) {
		case 'args': {
			const [min, max] = spec.arity;

			return fc.array(inner, { maxLength: Math.min(max ?? 3, 3), minLength: min });
		}
		case 'either':
		case 'named': {
			const names = Object.keys(spec.args);
			const required = spec.required ?? [];
			if (spec.rule === 'zip') return fc.tuple(fc.array(inner, { maxLength: 2, minLength: 1 }), fc.boolean()).map(([inputs, isLongest]) => ({ inputs, useLongestLength: isLongest }));

			const calendar = spec.rule === 'calendar' ? fc.constantFrom(['year', 'month', 'day'], ['isoWeekYear', 'isoWeek']) : undefined;
			const chosen = calendar ?? fc.subarray(names.filter(name => !required.includes(name)), { minLength: required.length > 0 ? 0 : 1 }).map(optional => [...required, ...optional]);

			return chosen.chain(list => fc.tuple(...list.map(name => arbArg(spec.args[name]!, inner).map(value => [name, value] as const)))).map(entries => Object.fromEntries(entries));
		}
		case 'empty': return fc.constant({});
		case 'literal': return op === '$meta' ? fc.constantFrom(...EXPR_META_KEYWORDS) : arbValue;
		case 'one': return inner;
	}
}
