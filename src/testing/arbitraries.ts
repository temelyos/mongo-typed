import fc from 'fast-check';

import type { ClauseErrorCode } from '../clauses/errors.js';

import { EXPR_OPERATORS, ExprOperatorName } from '../clauses/operators/expression.js';
import { META_KEYWORDS } from '../clauses/operators/projection.js';
import { INVALID_SEEDS, VALID_SEEDS } from './seeds.js';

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

/** A dotted path of fields, with array indexes after the first segment. */
const dottedPath = fc.array(fc.oneof({ arbitrary: field, weight: 4 }, { arbitrary: fc.nat(3).map(String), weight: 1 }), { maxLength: 2 })
	.chain(rest => field.map(first => [first, ...rest].join('.')));

const scalar = fc.oneof(
	fc.string({ maxLength: 6 }).filter(text => !text.startsWith('$')),
	fc.integer({ max: 100, min: -100 }),
	fc.boolean(),
	fc.constant(null),
	fc.date({ max: new Date('2030-01-01'), min: new Date('2000-01-01'), noInvalidDate: true })
);

/** A value a clause stores or compares whole: scalars, and objects and lists of them with safe keys. */
export const arbValue: fc.Arbitrary<unknown> = fc.letrec<{ value: unknown }>(tie => ({
	value: fc.oneof(
		{ depthSize: 'small', maxDepth: 2 },
		{ arbitrary: scalar, weight: 4 },
		{ arbitrary: fc.array(tie('value'), { maxLength: 3 }), weight: 1 },
		{ arbitrary: fc.dictionary(field, tie('value'), { maxKeys: 3 }), weight: 1 }
	)
})).value;

/** A field's condition: a value, or operators of every kind. */
function arbCondition(element: fc.Arbitrary<Record<string, unknown>>): fc.Arbitrary<unknown> {
	const operators: fc.Arbitrary<[string, unknown]>[] = [
		fc.tuple(fc.constantFrom('$eq', '$ne', '$gt', '$gte', '$lt', '$lte'), arbValue),
		fc.tuple(fc.constantFrom('$in', '$nin'), fc.array(fc.oneof(scalar, fc.constant(/^a/i)), { maxLength: 3 })),
		fc.tuple(fc.constant('$all'), fc.oneof(fc.array(scalar, { maxLength: 2 }), fc.array(fc.constant({ $elemMatch: { $gt: 1 } }), { maxLength: 2, minLength: 1 }))),
		fc.tuple(fc.constant('$exists'), fc.boolean()),
		fc.tuple(fc.constant('$type'), fc.constantFrom('string', 'array', 2)),
		fc.tuple(fc.constant('$regex'), fc.constantFrom('^a', 'b$')),
		fc.tuple(fc.constant('$options'), fc.constant('i')),
		fc.tuple(fc.constant('$size'), fc.nat(3)),
		fc.tuple(fc.constant('$mod'), fc.constant([2, 0])),
		fc.tuple(fc.constantFrom('$bitsAllClear', '$bitsAllSet', '$bitsAnyClear', '$bitsAnySet'), fc.constantFrom(1, [1, 5])),
		fc.tuple(fc.constant('$not'), fc.oneof(fc.constant({ $gt: 1 }), fc.constant(/x/))),
		fc.tuple(fc.constant('$elemMatch'), fc.oneof(element, fc.constant({ $gte: 1, $lt: 5 }))),
		fc.tuple(fc.constant('$geoWithin'), fc.constant({ $box: [[0, 0], [1, 1]] })),
		fc.tuple(fc.constant('$near'), fc.constant({ $geometry: { coordinates: [1, 2], type: 'Point' }, $maxDistance: 10 }))
	];
	const operatorObject = fc.uniqueArray(fc.oneof(...operators), { maxLength: 3, minLength: 1, selector: ([op]) => op }).map(entries => Object.fromEntries(entries));
	// eslint-disable-next-line perfectionist/sort-objects -- A DBRef gives $ref first.
	const dbRef = fc.string({ maxLength: 4 }).map(id => ({ $ref: 'users', $id: id }));

	return fc.oneof({ arbitrary: arbValue, weight: 3 }, { arbitrary: fc.constant(/^a/), weight: 1 }, { arbitrary: operatorObject, weight: 4 }, { arbitrary: dbRef, weight: 1 });
}

/** A document to insert: nested objects and lists with safe keys. */
export function arbDocument(): fc.Arbitrary<Record<string, unknown>> {
	return fc.dictionary(field, arbValue, { maxKeys: 4 });
}

/** An aggregation expression, drawn from every operator of `EXPR_OPERATORS`, with scopes, `$getField`, `$$ROOT` and user variables. */
export function arbExpression(options: { maxDepth?: number } = {}): fc.Arbitrary<unknown> {
	const maxDepth = options.maxDepth ?? 3;
	const operators = Object.keys(EXPR_OPERATORS) as ExprOperatorName[];
	const leaf = fc.oneof(
		dottedPath.map(path => `$${path}`),
		fc.constantFrom('$$ROOT', '$$CURRENT.total', '$$NOW', '$$REMOVE', '$$ROOT.owner.name'),
		scalar.filter(value => !(value instanceof Date)),
		fc.constant({ $literal: '$notAField' })
	);
	const build = (depth: number): fc.Arbitrary<unknown> => {
		if (depth >= maxDepth) return leaf;

		const inner = build(depth + 1);
		const operator = fc.constantFrom(...operators).chain(op => operand(op, inner).map(value => ({ [op]: value })));
		const scoped = fc.oneof(
			fc.tuple(fc.constantFrom('cost', 'line'), inner, inner).map(([name, value, body]) => ({ $let: { in: { $concat: [`$$${name}`, body] }, vars: { [name]: value } } })),
			fc.tuple(dottedPath, inner).map(([path, body]) => ({ $map: { as: 'line', in: { $add: ['$$line.qty', body] }, input: `$${path}` } })),
			fc.tuple(dottedPath, inner).map(([path, body]) => ({ $filter: { cond: { $gt: ['$$this.qty', body] }, input: `$${path}` } })),
			fc.tuple(field, inner).map(([name, input]) => ({ $getField: { field: name, input } }))
		);
		const document = fc.dictionary(field, inner, { maxKeys: 2, minKeys: 1 });

		return fc.oneof({ arbitrary: leaf, weight: 2 }, { arbitrary: operator, weight: 3 }, { arbitrary: scoped, weight: 1 }, { arbitrary: document, weight: 1 }, { arbitrary: fc.array(inner, { maxLength: 2 }), weight: 1 });
	};

	return build(0);
}

/**
 * A filter: logical operators and nesting, dotted paths, every field operator, `$expr`, the evaluation operators and
 * DBRefs; seeded with the cases parsers got wrong. `paths` draws its field paths from a model's own, e.g. those a
 * consumer reads off its zod schema, in place of generic ones.
 */
export function arbFilter(options: { maxDepth?: number, paths?: readonly string[] } = {}): fc.Arbitrary<Record<string, unknown>> {
	const maxDepth = options.maxDepth ?? 2;
	const fieldPath = options.paths && options.paths.length > 0 ? fc.constantFrom(...options.paths) : dottedPath;
	const build = (depth: number): fc.Arbitrary<Record<string, unknown>> => {
		const condition = arbCondition(depth < maxDepth ? build(depth + 1) : fc.constant({ name: 'x' }));
		const fieldEntry = fc.tuple(fieldPath, condition);
		const topLevel: fc.Arbitrary<[string, unknown]>[] = [
			fc.tuple(fc.constant('$expr'), arbExpression({ maxDepth: 2 })),
			fc.tuple(fc.constant('$comment'), fc.string({ maxLength: 4 })),
			fc.tuple(fc.constant('$where'), fc.constant('this.total > 1')),
			fc.tuple(fc.constant('$text'), fc.constant({ $search: 'x' })),
			fc.tuple(fc.constant('$jsonSchema'), fc.constant({ required: ['name'] }))
		];

		if (depth < maxDepth) {
			topLevel.push(fc.tuple(fc.constantFrom('$and', '$or', '$nor'), fc.array(build(depth + 1), { maxLength: 2, minLength: 1 })));
		}

		return fc.uniqueArray(fc.oneof({ arbitrary: fieldEntry, weight: 4 }, { arbitrary: fc.oneof(...topLevel), weight: 1 }), { maxLength: 3, selector: ([key]) => key })
			.map(entries => Object.fromEntries(entries));
	};

	return fc.oneof({ arbitrary: build(0), weight: 9 }, { arbitrary: fc.constantFrom(...VALID_SEEDS.filter(seed => seed.grammar === 'filter').map(seed => seed.raw as Record<string, unknown>)), weight: 1 });
}

/** A clause a parse must refuse, with the code: generated invalid forms and the seeded repros. */
export function arbInvalid(): fc.Arbitrary<InvalidClause> {
	const mixed = fc.tuple(dottedPath, field, scalar).map(([path, key, value]): InvalidClause => ({ code: 'MixedOperators', grammar: 'filter', raw: { [path]: { $eq: value, [key]: value } } }));
	const unknown = fc.tuple(dottedPath, fc.constantFrom('$like', '$contains', '$between', '$match')).map(([path, op]): InvalidClause => ({ code: 'UnknownOperator', grammar: 'filter', raw: { [path]: { [op]: 1 } } }));
	const unsafe = fc.constantFrom('__proto__', 'constructor', 'prototype').map((key): InvalidClause => ({ code: 'UnsafeKey', grammar: 'filter', raw: JSON.parse(`{"${key}": 1}`) }));
	const operatorSegment = fc.tuple(field, fc.constantFrom('$where', '$expr', '$x')).map(([path, segment]): InvalidClause => ({ code: 'OperatorSegment', grammar: 'filter', raw: { [`${path}.${segment}`]: 1 } }));
	const positional = fc.tuple(field, fc.constantFrom('$', '$[]', '$[e]')).map(([path, segment]): InvalidClause => ({ code: 'PositionalInFilter', grammar: 'filter', raw: { [`${path}.${segment}.qty`]: 1 } }));
	const conflict = fc.tuple(field, field).map(([path, below]): InvalidClause => ({ code: 'PathConflict', grammar: 'update', raw: { $set: { [path]: 1 }, $setOnInsert: { [`${path}.${below}`]: 2 } } }));
	const unknownUpdate = fc.constantFrom('$assign', '$append').map((op): InvalidClause => ({ code: 'UnknownOperator', grammar: 'update', raw: { [op]: { a: 1 } } }));
	const unknownExpression = fc.constantFrom('$push', '$top', '$bogus', '$rank').map((op): InvalidClause => ({ code: 'UnknownOperator', grammar: 'expression', raw: { [op]: '$a' } }));

	return fc.oneof(mixed, unknown, unsafe, operatorSegment, positional, conflict, unknownUpdate, unknownExpression, fc.constantFrom(...INVALID_SEEDS));
}

/**
 * A dotted path of `grammar`: fields, digits, and, in an update, positional segments. `edge` mixes in the forms parsers
 * get wrong (`a.`, `.a`, `a.00`, `a.-1`, `__proto__`, `$where`, `$`, very long paths), which a parse may refuse.
 */
export function arbPath(options: { edge?: boolean, grammar?: 'filter' | 'update' } = {}): fc.Arbitrary<string> {
	const positional = options.grammar === 'update'
		? fc.tuple(field, fc.constantFrom('$', '$[]'), field).map(segments => segments.join('.'))
		: dottedPath;
	const valid = fc.oneof({ arbitrary: dottedPath, weight: 4 }, { arbitrary: positional, weight: 1 });

	if (!options.edge) return valid;

	return fc.oneof(
		{ arbitrary: valid, weight: 4 },
		{ arbitrary: fc.constantFrom('a.', '.a', 'a..b', 'a.00', 'a.-1', '__proto__', 'owner.constructor', 'a.prototype', 'a.$where', '$', 'a.$', 'a.$[]', `a.${'b.'.repeat(200)}c`), weight: 1 }
	);
}

/** A find projection: inclusion or exclusion, with `$slice`, `$meta`, `$elemMatch` and nested objects. */
export function arbProjection(): fc.Arbitrary<Record<string, unknown>> {
	const included = fc.oneof(
		fc.constantFrom(1, true),
		fc.constantFrom(...META_KEYWORDS).map(keyword => ({ $meta: keyword })),
		fc.oneof(fc.integer({ max: 5, min: -5 }), fc.tuple(fc.nat(5), fc.integer({ max: 5, min: 1 }))).map(slice => ({ $slice: slice })),
		fc.constant({ $elemMatch: { qty: { $gt: 1 } } }),
		fc.constant({ $add: ['$total', 1] })
	);
	const excluded = fc.oneof(fc.constantFrom(0, false), fc.integer({ max: 5, min: 1 }).map(slice => ({ $slice: slice })));
	const keys = fc.uniqueArray(field, { maxLength: 4, minLength: 1 });

	return fc.oneof(
		fc.tuple(keys, fc.array(included, { maxLength: 4, minLength: 4 })).map(([names, values]) => Object.fromEntries(names.map((name, index) => [name, values[index]]))),
		fc.tuple(keys, fc.array(excluded, { maxLength: 4, minLength: 4 })).map(([names, values]) => Object.fromEntries(names.map((name, index) => [name, values[index]])))
	);
}

/**
 * An update: every operator, `$each` with its modifiers, `$rename`, positional paths with matching array filters (some
 * in `$or`), and pipelines of `$set`, `$addFields`, `$unset`, `$project` and `$replaceWith`. No two paths conflict.
 */
export function arbUpdate(): fc.Arbitrary<UpdateCase> {
	const operand: Record<string, fc.Arbitrary<unknown>> = {
		$addToSet: fc.oneof(scalar, fc.array(scalar, { maxLength: 2 }).map(each => ({ $each: each }))),
		$bit: fc.constantFrom({ and: 1 }, { or: 2 }, { xor: 3 }),
		$currentDate: fc.constantFrom(true, { $type: 'date' }, { $type: 'timestamp' }),
		$inc: fc.integer({ max: 9, min: -9 }),
		$max: arbValue,
		$min: arbValue,
		$mul: fc.integer({ max: 9, min: -9 }),
		$pop: fc.constantFrom(1, -1),
		$pull: fc.oneof(scalar, fc.constant({ $gte: 6 }), fc.constant({ qty: { $gt: 1 }, sku: 'a' })),
		$pullAll: fc.array(scalar, { maxLength: 2 }),
		$push: fc.oneof(scalar, fc.tuple(fc.array(scalar, { maxLength: 2 }), fc.nat(3)).map(([each, at]) => ({ $each: each, $position: at, $slice: 5, $sort: 1 }))),
		$set: arbValue,
		$setOnInsert: arbValue,
		$unset: fc.constantFrom('', 1, true)
	};
	const entry = fc.constantFrom(...Object.keys(operand), '$rename').chain(op => (op === '$rename' ? fc.constant([op, 'renamed'] as const) : operand[op]!.map(value => [op, value] as const)));
	const statement = fc.uniqueArray(fc.tuple(field, entry), { maxLength: 4, minLength: 1, selector: ([name]) => name }).map((entries) => {
		const update: Record<string, Record<string, unknown>> = {};

		for (const [name, [op, value]] of entries) (update[op] ??= {})[name] = op === '$rename' ? `${name}Renamed` : value;

		return { update };
	});
	const positional = fc.tuple(fc.constantFrom('$', '$[]', '$[e]'), scalar, fc.boolean()).map(([segment, value, isOr]): UpdateCase => {
		const update = { $set: { [`lines.${segment}.qty`]: value } };

		if (segment !== '$[e]') return { update };

		return { arrayFilters: [isOr ? { $or: [{ 'e.sku': 'a' }, { 'e.sku': 'b' }] } : { 'e.qty': { $gt: 1 } }], update };
	});
	const expression = arbExpression({ maxDepth: 2 });
	const pipeline = fc.array(fc.oneof(
		fc.uniqueArray(fc.tuple(field, expression), { maxLength: 3, minLength: 1, selector: ([name]) => name }).chain(fields => fc.constantFrom('$set', '$addFields').map(stage => ({ [stage]: Object.fromEntries(fields) }))),
		fc.uniqueArray(field, { maxLength: 2, minLength: 1 }).map(paths => ({ $unset: paths })),
		fc.uniqueArray(field, { maxLength: 3, minLength: 1 }).map(paths => ({ $project: Object.fromEntries(paths.map(path => [path, 1])) })),
		fc.constant({ $replaceWith: { $mergeObjects: ['$$ROOT', { seen: true }] } })
	), { maxLength: 3, minLength: 1 }).map((stages): UpdateCase => ({ update: stages }));

	return fc.oneof({ arbitrary: statement, weight: 4 }, { arbitrary: positional, weight: 1 }, { arbitrary: pipeline, weight: 2 }, {
		arbitrary: fc.constantFrom(...VALID_SEEDS.filter(seed => seed.grammar === 'update').map(seed => ({ arrayFilters: seed.arrayFilters, update: seed.raw }) as UpdateCase)),
		weight: 1
	});
}

/** The operand of `op`, drawn by its shape in `EXPR_OPERATORS`. */
function operand(op: ExprOperatorName, inner: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> {
	const spec = EXPR_OPERATORS[op] as (typeof EXPR_OPERATORS)[ExprOperatorName];

	switch (spec.shape) {
		case 'args': return fc.oneof(fc.array(inner, { maxLength: 3 }), inner.filter(value => !Array.isArray(value)));
		case 'either':
		case 'named': {
			const args = Object.entries(spec.args).map(([name, kind]) => {
				switch (kind) {
					case 'branches': return fc.array(fc.tuple(inner, inner).map(([when, then]) => ({ case: when, then })), { maxLength: 2, minLength: 1 }).map(branches => [name, branches] as const);
					case 'expr': return inner.map(value => [name, value] as const);
					case 'exprs': return fc.array(inner, { maxLength: 2 }).map(items => [name, items] as const);
					case 'literal': return fc.constantFrom('x', 1, 'js').map(value => [name, value] as const);
					case 'vars': return fc.dictionary(fc.constantFrom('cost', 'line'), inner, { maxKeys: 2 }).map(vars => [name, vars] as const);
				}
			});

			const required: readonly string[] = (spec as { required?: readonly string[] }).required ?? [];
			const names = Object.keys(spec.args);
			const always = args.filter((_, index) => required.includes(names[index]!));
			const optional = args.filter((_, index) => !required.includes(names[index]!));

			return fc.subarray(optional, { minLength: always.length > 0 ? 0 : 1 }).chain(chosen => fc.tuple(...always, ...chosen)).map(entries => Object.fromEntries(entries));
		}
		case 'empty': return fc.constant({});
		case 'literal': return op === '$meta' ? fc.constantFrom(...META_KEYWORDS) : arbValue;
	}
}
