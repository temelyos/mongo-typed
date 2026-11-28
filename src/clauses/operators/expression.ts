/**
 * The aggregation expression operators of MongoDB 8.0 (`MONGODB_VERSION`)
 * (https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/), with the accumulators MongoDB also takes as
 * expressions (`$avg`, `$max`, `$median`, `$min`, `$percentile`, `$stdDevPop`, `$stdDevSamp`, `$sum`) and `$accumulator`.
 * Accumulators and window operators only `$group`, `$bucket` and `$setWindowFields` take (`$push`, `$top`, `$rank`, ...)
 * are not expressions: MongoDB refuses them as unrecognized expressions.
 *
 * Its keys are the operators of the `Expr` type, exactly: `expression.type-spec.ts` fails to compile if one has an
 * operator the other lacks.
 *
 * Shapes:
 * - `args`: a list of expressions, or one expression standing for a list of one;
 * - `named`: an object of named arguments, each an expression (`expr`), a list of them (`exprs`), a value that isn't
 *   evaluated (`literal`), variables (`vars`, `$let`) or `$switch` branches (`branches`);
 * - `either`: named arguments when the operand is an object of them, otherwise `args`;
 * - `literal`: a value taken as it is (`$literal`, `$meta`);
 * - `empty`: `{}` (`$rand`).
 *
 * `isOpaque` marks the operators that run code: what they read can't be known from the expression. `required` lists
 * the named arguments MongoDB refuses an operator without.
 */

export type ArgKind = 'branches' | 'expr' | 'exprs' | 'literal' | 'vars';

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
	| { args: Readonly<Record<string, ArgKind>>, category: ExprCategory, isOpaque?: true, required?: readonly string[], shape: 'either' | 'named' }
	| { category: ExprCategory, shape: 'args' | 'empty' | 'literal' };

const args = <TCategory extends ExprCategory>(category: TCategory) => ({ category, shape: 'args' }) as const;
const datePart = { args: { date: 'expr', timezone: 'expr' }, category: 'date', required: ['date'], shape: 'either' } as const;
const firstN = { args: { input: 'expr', n: 'expr' }, category: 'array', required: ['input', 'n'], shape: 'named' } as const;
const regex = { args: { input: 'expr', options: 'expr', regex: 'expr' }, category: 'string', required: ['input', 'regex'], shape: 'named' } as const;
const replace = { args: { find: 'expr', input: 'expr', replacement: 'expr' }, category: 'string', required: ['find', 'input', 'replacement'], shape: 'named' } as const;
const trim = { args: { chars: 'expr', input: 'expr' }, category: 'string', required: ['input'], shape: 'named' } as const;
const dateMath = { args: { amount: 'expr', startDate: 'expr', timezone: 'expr', unit: 'expr' }, category: 'date', required: ['amount', 'startDate', 'unit'], shape: 'named' } as const;

// eslint-disable-next-line @temelyos/naming-convention -- Named as MongoDB's operator tables are, beside UNSAFE_KEYS and UPDATE_STAGES.
export const EXPR_OPERATORS = {
	$abs: args('arithmetic'),
	$accumulator: {
		args: { accumulate: 'literal', accumulateArgs: 'exprs', finalize: 'literal', init: 'literal', initArgs: 'exprs', lang: 'literal', merge: 'literal' },
		category: 'custom',
		isOpaque: true,
		required: ['accumulate', 'accumulateArgs', 'init', 'lang', 'merge'],
		shape: 'named'
	},
	$acos: args('trigonometry'),
	$acosh: args('trigonometry'),
	$add: args('arithmetic'),
	$allElementsTrue: args('set'),
	$and: args('boolean'),
	$anyElementTrue: args('set'),
	$arrayElemAt: args('array'),
	$arrayToObject: args('array'),
	$asin: args('trigonometry'),
	$asinh: args('trigonometry'),
	$atan: args('trigonometry'),
	$atan2: args('trigonometry'),
	$atanh: args('trigonometry'),
	$avg: args('accumulator'),
	$binarySize: args('dataSize'),
	$bitAnd: args('bitwise'),
	$bitNot: args('bitwise'),
	$bitOr: args('bitwise'),
	$bitXor: args('bitwise'),
	$bsonSize: args('dataSize'),
	$ceil: args('arithmetic'),
	$cmp: args('comparison'),
	$concat: args('string'),
	$concatArrays: args('array'),
	$cond: { args: { else: 'expr', if: 'expr', then: 'expr' }, category: 'conditional', required: ['else', 'if', 'then'], shape: 'either' },
	$convert: { args: { format: 'expr', input: 'expr', onError: 'expr', onNull: 'expr', to: 'expr' }, category: 'type', required: ['input', 'to'], shape: 'named' },
	$cos: args('trigonometry'),
	$cosh: args('trigonometry'),
	$dateAdd: dateMath,
	$dateDiff: { args: { endDate: 'expr', startDate: 'expr', startOfWeek: 'expr', timezone: 'expr', unit: 'expr' }, category: 'date', required: ['endDate', 'startDate', 'unit'], shape: 'named' },
	$dateFromParts: {
		args: { day: 'expr', hour: 'expr', isoDayOfWeek: 'expr', isoWeek: 'expr', isoWeekYear: 'expr', millisecond: 'expr', minute: 'expr', month: 'expr', second: 'expr', timezone: 'expr', year: 'expr' },
		category: 'date',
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
	$degreesToRadians: args('trigonometry'),
	$divide: args('arithmetic'),
	$eq: args('comparison'),
	$exp: args('arithmetic'),
	$filter: { args: { as: 'literal', cond: 'expr', input: 'expr', limit: 'expr' }, category: 'array', required: ['cond', 'input'], shape: 'named' },
	$first: args('array'),
	$firstN: firstN,
	$floor: args('arithmetic'),
	$function: { args: { args: 'exprs', body: 'literal', lang: 'literal' }, category: 'custom', isOpaque: true, required: ['args', 'body', 'lang'], shape: 'named' },
	$getField: { args: { field: 'expr', input: 'expr' }, category: 'miscellaneous', required: ['field'], shape: 'either' },
	$gt: args('comparison'),
	$gte: args('comparison'),
	$hour: datePart,
	$ifNull: args('conditional'),
	$in: args('array'),
	$indexOfArray: args('array'),
	$indexOfBytes: args('string'),
	$indexOfCP: args('string'),
	$isArray: args('array'),
	$isNumber: args('type'),
	$isoDayOfWeek: datePart,
	$isoWeek: datePart,
	$isoWeekYear: datePart,
	$last: args('array'),
	$lastN: firstN,
	$let: { args: { in: 'expr', vars: 'vars' }, category: 'variable', required: ['in', 'vars'], shape: 'named' },
	$literal: { category: 'literal', shape: 'literal' },
	$ln: args('arithmetic'),
	$log: args('arithmetic'),
	$log10: args('arithmetic'),
	$lt: args('comparison'),
	$lte: args('comparison'),
	$ltrim: trim,
	$map: { args: { as: 'literal', in: 'expr', input: 'expr' }, category: 'array', required: ['in', 'input'], shape: 'named' },
	$max: args('accumulator'),
	$maxN: firstN,
	$median: { args: { input: 'expr', method: 'literal' }, category: 'accumulator', required: ['input', 'method'], shape: 'named' },
	$mergeObjects: args('object'),
	$meta: { category: 'text', shape: 'literal' },
	$millisecond: datePart,
	$min: args('accumulator'),
	$minN: firstN,
	$minute: datePart,
	$mod: args('arithmetic'),
	$month: datePart,
	$multiply: args('arithmetic'),
	$ne: args('comparison'),
	$not: args('boolean'),
	$objectToArray: args('object'),
	$or: args('boolean'),
	$percentile: { args: { input: 'expr', method: 'literal', p: 'expr' }, category: 'accumulator', required: ['input', 'method', 'p'], shape: 'named' },
	$pow: args('arithmetic'),
	$radiansToDegrees: args('trigonometry'),
	$rand: { category: 'miscellaneous', shape: 'empty' },
	$range: args('array'),
	$reduce: { args: { in: 'expr', initialValue: 'expr', input: 'expr' }, category: 'array', required: ['in', 'initialValue', 'input'], shape: 'named' },
	$regexFind: regex,
	$regexFindAll: regex,
	$regexMatch: regex,
	$replaceAll: replace,
	$replaceOne: replace,
	$reverseArray: args('array'),
	$round: args('arithmetic'),
	$rtrim: trim,
	$sampleRate: args('miscellaneous'),
	$second: datePart,
	$setDifference: args('set'),
	$setEquals: args('set'),
	$setField: { args: { field: 'expr', input: 'expr', value: 'expr' }, category: 'object', required: ['field', 'input', 'value'], shape: 'named' },
	$setIntersection: args('set'),
	$setIsSubset: args('set'),
	$setUnion: args('set'),
	$sin: args('trigonometry'),
	$sinh: args('trigonometry'),
	$size: args('array'),
	$slice: args('array'),
	$sortArray: { args: { input: 'expr', sortBy: 'literal' }, category: 'array', required: ['input', 'sortBy'], shape: 'named' },
	$split: args('string'),
	$sqrt: args('arithmetic'),
	$stdDevPop: args('accumulator'),
	$stdDevSamp: args('accumulator'),
	$strcasecmp: args('string'),
	$strLenBytes: args('string'),
	$strLenCP: args('string'),
	$substr: args('string'),
	$substrBytes: args('string'),
	$substrCP: args('string'),
	$subtract: args('arithmetic'),
	$sum: args('accumulator'),
	$switch: { args: { branches: 'branches', default: 'expr' }, category: 'conditional', required: ['branches'], shape: 'named' },
	$tan: args('trigonometry'),
	$tanh: args('trigonometry'),
	$toBool: args('type'),
	$toDate: args('type'),
	$toDecimal: args('type'),
	$toDouble: args('type'),
	$toHashedIndexKey: args('miscellaneous'),
	$toInt: args('type'),
	$toLong: args('type'),
	$toLower: args('string'),
	$toObjectId: args('type'),
	$toString: args('type'),
	$toUpper: args('string'),
	$toUUID: args('type'),
	$trim: trim,
	$trunc: args('arithmetic'),
	$tsIncrement: args('timestamp'),
	$tsSecond: args('timestamp'),
	$type: args('type'),
	$unsetField: { args: { field: 'expr', input: 'expr' }, category: 'object', required: ['field', 'input'], shape: 'named' },
	$week: datePart,
	$year: datePart,
	$zip: { args: { defaults: 'expr', inputs: 'exprs', useLongestLength: 'literal' }, category: 'array', required: ['inputs'], shape: 'named' }
} as const satisfies Record<`$${string}`, ExprOperatorSpec>;

export type ExprOperatorName = keyof typeof EXPR_OPERATORS;

export function isExprOperator(key: string): key is ExprOperatorName {
	return Object.hasOwn(EXPR_OPERATORS, key);
}
