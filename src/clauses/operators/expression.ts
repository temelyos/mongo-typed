/**
 * The aggregation expression operators of MongoDB 8.0 (https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/),
 * with the accumulators it also takes as expressions (`$avg`, `$max`, `$median`, `$min`, `$percentile`, `$stdDevPop`,
 * `$stdDevSamp`, `$sum`). Accumulators only `$group` and `$setWindowFields` take (`$push`, `$top`, `$accumulator`) are
 * not expressions: mongod refuses them as unknown. The keys are exactly the `Expr` type's operators, and a named
 * operator's arguments exactly its operand's keys (`expression-types.spec.ts`).
 *
 * Shapes: `args` is a list (or one expression standing for a list of one) of `arity` items; `one` is one expression,
 * an array among them; `named` is an object of named arguments; `either` is named arguments, or else a list of `arity`
 * (one expression without it); `literal` and `empty` are values taken as given. The arities are mongod 8.0.17's.
 */

/**
 * What a named argument takes: an expression; a list of them (`exprs`), or a list or one (`exprList`); a value never
 * evaluated (`literal`); `$let`'s variables, `$switch`'s branches; or a constant mongod checks: a user variable's name,
 * a sort spec, `'approximate'`, `'js'`, code, a field name, or probabilities (a list of numbers in [0, 1]).
 */
export type ArgKind = 'approximate' | 'branches' | 'code' | 'expr' | 'exprList' | 'exprs' | 'fieldName' | 'js' | 'literal' | 'probabilities' | 'sortSpec' | 'variable' | 'vars';

export type ExprCategory =
	| 'accumulator'
	| 'arithmetic'
	| 'array'
	| 'bitwise'
	| 'boolean'
	| 'comparison'
	| 'conditional'
	| 'custom'
	| 'dataSize'
	| 'date'
	| 'literal'
	| 'miscellaneous'
	| 'object'
	| 'set'
	| 'string'
	| 'text'
	| 'timestamp'
	| 'trigonometry'
	| 'type'
	| 'variable';

export type ExprOperatorSpec =
	| {
		args: Readonly<Record<string, ArgKind>>,
		arity?: readonly [number, null | number],
		category: ExprCategory,
		isOpaque?: true,
		required?: readonly string[],
		/**
		 * `calendar`: either `year` or `isoWeekYear`, and no natural part beside an ISO one; `zip`: `useLongestLength` a
		 * boolean, `defaults` only with it, a list as long as `inputs`.
		 */
		rule?: 'calendar' | 'zip',
		shape: 'either' | 'named'
	}
	| { arity: readonly [number, null | number], category: ExprCategory, shape: 'args' }
	| { category: ExprCategory, rule?: 'metaKeyword', shape: 'empty' | 'literal' | 'one' };

/** The keywords `$meta` takes in an expression (https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/meta/). */
export const EXPR_META_KEYWORDS = ['geoNearDistance', 'geoNearPoint', 'indexKey', 'randVal', 'recordId', 'searchHighlights', 'searchScore', 'searchScoreDetails', 'searchSequenceToken', 'sortKey', 'textScore', 'vectorSearchScore'] as const;

const one = <TCategory extends ExprCategory>(category: TCategory) => ({ arity: [1, 1], category, shape: 'args' }) as const;
const two = <TCategory extends ExprCategory>(category: TCategory) => ({ arity: [2, 2], category, shape: 'args' }) as const;
const many = <TCategory extends ExprCategory>(category: TCategory) => ({ arity: [0, null], category, shape: 'args' }) as const;
const datePart = { args: { date: 'expr', timezone: 'expr' }, arity: [1, 1], category: 'date', required: ['date'], shape: 'either' } as const;
const firstN = { args: { input: 'expr', n: 'expr' }, category: 'array', required: ['input', 'n'], shape: 'named' } as const;
const regex = { args: { input: 'expr', options: 'expr', regex: 'expr' }, category: 'string', required: ['input', 'regex'], shape: 'named' } as const;
const replace = { args: { find: 'expr', input: 'expr', replacement: 'expr' }, category: 'string', required: ['find', 'input', 'replacement'], shape: 'named' } as const;
const trim = { args: { chars: 'expr', input: 'expr' }, category: 'string', required: ['input'], shape: 'named' } as const;
const dateMath = { args: { amount: 'expr', startDate: 'expr', timezone: 'expr', unit: 'expr' }, category: 'date', required: ['amount', 'startDate', 'unit'], shape: 'named' } as const;

export const EXPR_OPERATORS = {
	$abs: one('arithmetic'),
	$acos: one('trigonometry'),
	$acosh: one('trigonometry'),
	$add: many('arithmetic'),
	$allElementsTrue: one('set'),
	$and: many('boolean'),
	$anyElementTrue: one('set'),
	$arrayElemAt: two('array'),
	$arrayToObject: one('array'),
	$asin: one('trigonometry'),
	$asinh: one('trigonometry'),
	$atan: one('trigonometry'),
	$atan2: two('trigonometry'),
	$atanh: one('trigonometry'),
	$avg: many('accumulator'),
	$binarySize: one('dataSize'),
	$bitAnd: many('bitwise'),
	$bitNot: one('bitwise'),
	$bitOr: many('bitwise'),
	$bitXor: many('bitwise'),
	$bsonSize: one('dataSize'),
	$ceil: one('arithmetic'),
	$cmp: two('comparison'),
	$concat: many('string'),
	$concatArrays: many('array'),
	$cond: { args: { else: 'expr', if: 'expr', then: 'expr' }, arity: [3, 3], category: 'conditional', required: ['else', 'if', 'then'], shape: 'either' },
	$convert: { args: { format: 'expr', input: 'expr', onError: 'expr', onNull: 'expr', to: 'expr' }, category: 'type', required: ['input', 'to'], shape: 'named' },
	$cos: one('trigonometry'),
	$cosh: one('trigonometry'),
	$dateAdd: dateMath,
	$dateDiff: { args: { endDate: 'expr', startDate: 'expr', startOfWeek: 'expr', timezone: 'expr', unit: 'expr' }, category: 'date', required: ['endDate', 'startDate', 'unit'], shape: 'named' },
	$dateFromParts: {
		args: { day: 'expr', hour: 'expr', isoDayOfWeek: 'expr', isoWeek: 'expr', isoWeekYear: 'expr', millisecond: 'expr', minute: 'expr', month: 'expr', second: 'expr', timezone: 'expr', year: 'expr' },
		category: 'date',
		rule: 'calendar',
		shape: 'named'
	},
	$dateFromString: { args: { dateString: 'expr', format: 'expr', onError: 'expr', onNull: 'expr', timezone: 'expr' }, category: 'date', required: ['dateString'], shape: 'named' },
	$dateSubtract: dateMath,
	$dateToParts: { args: { date: 'expr', iso8601: 'expr', timezone: 'expr' }, category: 'date', required: ['date'], shape: 'named' },
	$dateToString: { args: { date: 'expr', format: 'expr', onNull: 'expr', timezone: 'expr' }, category: 'date', required: ['date'], shape: 'named' },
	$dateTrunc: { args: { binSize: 'expr', date: 'expr', startOfWeek: 'expr', timezone: 'expr', unit: 'expr' }, category: 'date', required: ['date', 'unit'], shape: 'named' },
	$dayOfMonth: datePart,
	$dayOfWeek: datePart,
	$dayOfYear: datePart,
	$degreesToRadians: one('trigonometry'),
	$divide: two('arithmetic'),
	$eq: two('comparison'),
	$exp: one('arithmetic'),
	$filter: { args: { as: 'variable', cond: 'expr', input: 'expr', limit: 'expr' }, category: 'array', required: ['cond', 'input'], shape: 'named' },
	$first: one('array'),
	$firstN: firstN,
	$floor: one('arithmetic'),
	$function: { args: { args: 'exprList', body: 'code', lang: 'js' }, category: 'custom', isOpaque: true, required: ['args', 'body', 'lang'], shape: 'named' },
	$getField: { args: { field: 'expr', input: 'expr' }, category: 'miscellaneous', required: ['field', 'input'], shape: 'either' },
	$gt: two('comparison'),
	$gte: two('comparison'),
	$hour: datePart,
	$ifNull: { arity: [2, null], category: 'conditional', shape: 'args' },
	$in: two('array'),
	$indexOfArray: { arity: [2, 4], category: 'array', shape: 'args' },
	$indexOfBytes: { arity: [2, 4], category: 'string', shape: 'args' },
	$indexOfCP: { arity: [2, 4], category: 'string', shape: 'args' },
	$isArray: one('array'),
	$isNumber: one('type'),
	$isoDayOfWeek: datePart,
	$isoWeek: datePart,
	$isoWeekYear: datePart,
	$last: one('array'),
	$lastN: firstN,
	$let: { args: { in: 'expr', vars: 'vars' }, category: 'variable', required: ['in', 'vars'], shape: 'named' },
	$literal: { category: 'literal', shape: 'literal' },
	$ln: one('arithmetic'),
	$log: two('arithmetic'),
	$log10: one('arithmetic'),
	$lt: two('comparison'),
	$lte: two('comparison'),
	$ltrim: trim,
	$map: { args: { as: 'variable', in: 'expr', input: 'expr' }, category: 'array', required: ['in', 'input'], shape: 'named' },
	$max: many('accumulator'),
	$maxN: firstN,
	$median: { args: { input: 'expr', method: 'approximate' }, category: 'accumulator', required: ['input', 'method'], shape: 'named' },
	$mergeObjects: many('object'),
	$meta: { category: 'text', rule: 'metaKeyword', shape: 'literal' },
	$millisecond: datePart,
	$min: many('accumulator'),
	$minN: firstN,
	$minute: datePart,
	$mod: two('arithmetic'),
	$month: datePart,
	$multiply: many('arithmetic'),
	$ne: two('comparison'),
	$not: one('boolean'),
	$objectToArray: one('object'),
	$or: many('boolean'),
	$percentile: { args: { input: 'expr', method: 'approximate', p: 'probabilities' }, category: 'accumulator', required: ['input', 'method', 'p'], shape: 'named' },
	$pow: two('arithmetic'),
	$radiansToDegrees: one('trigonometry'),
	$rand: { category: 'miscellaneous', shape: 'empty' },
	$range: { arity: [2, 3], category: 'array', shape: 'args' },
	$reduce: { args: { in: 'expr', initialValue: 'expr', input: 'expr' }, category: 'array', required: ['in', 'initialValue', 'input'], shape: 'named' },
	$regexFind: regex,
	$regexFindAll: regex,
	$regexMatch: regex,
	$replaceAll: replace,
	$replaceOne: replace,
	$reverseArray: one('array'),
	$round: { arity: [1, 2], category: 'arithmetic', shape: 'args' },
	$rtrim: trim,
	$second: datePart,
	$setDifference: two('set'),
	$setEquals: { arity: [2, null], category: 'set', shape: 'args' },
	$setField: { args: { field: 'fieldName', input: 'expr', value: 'expr' }, category: 'object', required: ['field', 'input', 'value'], shape: 'named' },
	$setIntersection: many('set'),
	$setIsSubset: two('set'),
	$setUnion: many('set'),
	$sin: one('trigonometry'),
	$sinh: one('trigonometry'),
	$size: one('array'),
	$slice: { arity: [2, 3], category: 'array', shape: 'args' },
	$sortArray: { args: { input: 'expr', sortBy: 'sortSpec' }, category: 'array', required: ['input', 'sortBy'], shape: 'named' },
	$split: two('string'),
	$sqrt: one('arithmetic'),
	$stdDevPop: many('accumulator'),
	$stdDevSamp: many('accumulator'),
	$strcasecmp: two('string'),
	$strLenBytes: one('string'),
	$strLenCP: one('string'),
	$substr: { arity: [3, 3], category: 'string', shape: 'args' },
	$substrBytes: { arity: [3, 3], category: 'string', shape: 'args' },
	$substrCP: { arity: [3, 3], category: 'string', shape: 'args' },
	$subtract: two('arithmetic'),
	$sum: many('accumulator'),
	$switch: { args: { branches: 'branches', default: 'expr' }, category: 'conditional', required: ['branches'], shape: 'named' },
	$tan: one('trigonometry'),
	$tanh: one('trigonometry'),
	$toBool: one('type'),
	$toDate: one('type'),
	$toDecimal: one('type'),
	$toDouble: one('type'),
	$toHashedIndexKey: { category: 'miscellaneous', shape: 'one' },
	$toInt: one('type'),
	$toLong: one('type'),
	$toLower: one('string'),
	$toObjectId: one('type'),
	$toString: one('type'),
	$toUpper: one('string'),
	$toUUID: one('type'),
	$trim: trim,
	$trunc: { arity: [1, 2], category: 'arithmetic', shape: 'args' },
	$tsIncrement: one('timestamp'),
	$tsSecond: one('timestamp'),
	$type: one('type'),
	$unsetField: { args: { field: 'fieldName', input: 'expr' }, category: 'object', required: ['field', 'input'], shape: 'named' },
	$week: datePart,
	$year: datePart,
	$zip: { args: { defaults: 'expr', inputs: 'exprs', useLongestLength: 'literal' }, category: 'array', required: ['inputs'], rule: 'zip', shape: 'named' }
} as const satisfies Record<`$${string}`, ExprOperatorSpec>;

export type ExprOperatorName = keyof typeof EXPR_OPERATORS;

export function isExprOperator(key: string): key is ExprOperatorName {
	return Object.hasOwn(EXPR_OPERATORS, key);
}
