import type { InvalidClause } from './arbitraries.js';

/** A clause a parse accepts, mixed into the arbitraries: a form walkers of clauses have read differently. */
export interface ValidSeed {
	arrayFilters?: readonly object[],
	/** What makes the form hard to read. */
	form: string,
	grammar: 'filter' | 'update',
	raw: unknown
}

const HEX_ID = '6650a0000000000000000001';

export const VALID_SEEDS: readonly ValidSeed[] = [
	{ form: 'a write below a field, into its envelope', grammar: 'update', raw: { $set: { 'sealed.ciphertext': 'plain' } } },
	{ form: 'a value stored by $max', grammar: 'update', raw: { $max: { sealed: 'plain' } } },
	{ form: 'a value moved by $rename', grammar: 'update', raw: { $rename: { note: 'sealed' } } },
	{ form: 'a value computed by $inc below a field', grammar: 'update', raw: { $inc: { 'sealed.version': 1 } } },
	{ form: 'a pipeline storing a constant', grammar: 'update', raw: [{ $set: { owner: 'B', sealed: 'plain' } }] },
	{ form: 'an $eq on _id', grammar: 'filter', raw: { _id: { $eq: 'X' } } },
	{ form: 'a $in of one value given twice', grammar: 'filter', raw: { name: { $in: ['n', 'n'] } } },
	{ form: 'a $all of one value', grammar: 'filter', raw: { name: { $all: ['n'] } } },
	{ form: 'a single-arm $or', grammar: 'filter', raw: { $or: [{ name: 'n' }] } },
	{ form: 'one path pinned to two values', grammar: 'filter', raw: { $and: [{ owner: 'A' }, { owner: 'B' }] } },
	{ form: '$eq beside another operator', grammar: 'filter', raw: { name: { $eq: 'n', $exists: true } } },
	{ arrayFilters: [{ $or: [{ 'e.sku': 'a' }, { 'e.sku': 'b' }] }], form: 'an array filter in $or', grammar: 'update', raw: { $set: { 'lines.$[e].qty': 1 } } },
	{ form: 'an embedded document compared whole', grammar: 'filter', raw: { members: { userId: HEX_ID } } },
	{ form: 'a list of documents compared whole', grammar: 'filter', raw: { members: [{ userId: HEX_ID }] } },
	{ form: 'an index segment in a write', grammar: 'update', raw: { $set: { 'lines.0.productId': HEX_ID } } },
	{ form: 'an element written whole by index', grammar: 'update', raw: { $set: { 'lines.0': { productId: HEX_ID } } } },
	{ form: 'an index segment in a filter', grammar: 'filter', raw: { 'lines.0.productId': HEX_ID } },
	{ form: 'ids pulled by $pullAll', grammar: 'update', raw: { $pullAll: { memberIds: [HEX_ID] } } },
	{ form: 'a path below a reference in $nor', grammar: 'filter', raw: { $nor: [{ 'author.name': 'x' }] } },
	{ form: 'an $expr comparing an id inside $and', grammar: 'filter', raw: { $and: [{ $expr: { $eq: ['$ownerId', HEX_ID] } }] } },
	{ form: 'a list and a path below a record seeded by an upsert', grammar: 'filter', raw: { '_id': 'X', 'data.level.tier': 'gold', 'tags': ['a'] } },
	{ form: 'a scope field written', grammar: 'update', raw: { $set: { owner: 'B' } } },
	{ form: 'a scope field removed', grammar: 'update', raw: { $unset: { owner: '' } } },
	{ form: 'an element pushed', grammar: 'update', raw: { $push: { editors: 'u' } } },
	{ form: 'an element field written by index', grammar: 'update', raw: { $set: { 'editors.0.user': 'u' } } },
	{ form: 'a value renamed onto a field', grammar: 'update', raw: { $rename: { x: 'status' } } },
	{ form: 'a $in of one value', grammar: 'filter', raw: { owner: { $in: ['B'] } } },
	{ form: 'a document inside $in', grammar: 'filter', raw: { ref: { $in: [{ name: 'x' }] } } }
];

/** Forms a parse refuses, each with its code. */
export const INVALID_SEEDS: readonly InvalidClause[] = [
	{ code: 'MixedOperators', grammar: 'filter', raw: { a: { $eq: 2, b: 1 } } },
	// eslint-disable-next-line perfectionist/sort-objects -- The field comes first.
	{ code: 'MixedOperators', grammar: 'filter', raw: { a: { b: 1, $eq: 2 } } },
	{ code: 'OperatorSegment', grammar: 'filter', raw: { 'author.$where': 'this.email.length > 3' } },
	{ code: 'OperatorSegment', grammar: 'filter', raw: { 'a.$expr': 1 } },
	{ code: 'UnsafeKey', grammar: 'filter', raw: JSON.parse('{"__proto__": {"name": "x"}}') },
	{ code: 'EmptySegment', grammar: 'update', raw: { $set: { 'sealed.': 'x' } } },
	{ code: 'OperatorSegment', grammar: 'update', raw: { $set: { 'a.$where': 1 } } },
	{ code: 'UnsafeKey', grammar: 'update', raw: { $set: { constructor: 'x', name: 'After' } } },
	{ code: 'PathConflict', grammar: 'update', raw: { $set: { region: 'e' }, $setOnInsert: { region: 'w' } } },
	{ arrayFilters: [{ 'e.sku': 'a' }], code: 'MissingArrayFilter', grammar: 'update', raw: { $set: { 'lines.$[f].qty': 1 } } }
];
