import type { InvalidClause } from './arbitraries.js';

/** A clause a parse accepts, mixed into the arbitraries. */
export interface ValidSeed {
	arrayFilters?: readonly object[],
	grammar: 'filter' | 'update',
	raw: unknown,
	/** The disagreement it reproduces, in the clause library's survey (D1–D20). */
	repro: string
}

const HEX_ID = '6650a0000000000000000001';

/** The repros of the walkers' disagreements that a parse accepts, so every arbitrary tries them. */
export const VALID_SEEDS: readonly ValidSeed[] = [
	{ grammar: 'update', raw: { $set: { 'token.ciphertext': 'plain' } }, repro: 'D1' },
	{ grammar: 'update', raw: { $max: { token: 'plain' } }, repro: 'D1' },
	{ grammar: 'update', raw: { $rename: { note: 'token' } }, repro: 'D1' },
	{ grammar: 'update', raw: { $inc: { 'token.dekVersion': 1 } }, repro: 'D1' },
	{ grammar: 'update', raw: [{ $set: { token: 'plain' } }], repro: 'D1, D6' },
	{ grammar: 'filter', raw: { _id: { $eq: 'X' } }, repro: 'D2' },
	{ grammar: 'filter', raw: { name: { $in: ['n', 'n'] } }, repro: 'D2, D5' },
	{ grammar: 'filter', raw: { name: { $all: ['n'] } }, repro: 'D2, D5' },
	{ grammar: 'filter', raw: { $or: [{ name: 'n' }] }, repro: 'D2, D5' },
	{ grammar: 'filter', raw: { $and: [{ organization: 'A' }, { organization: 'B' }] }, repro: 'D2, D16' },
	{ grammar: 'filter', raw: { name: { $eq: 'n', $exists: true } }, repro: 'D2' },
	{ grammar: 'update', raw: [{ $set: { organization: 'B', secret: 'x' } }], repro: 'D6' },
	{ arrayFilters: [{ $or: [{ 'e.sku': 'a' }, { 'e.sku': 'b' }] }], grammar: 'update', raw: { $set: { 'lines.$[e].qty': 1 } }, repro: 'D7' },
	{ grammar: 'filter', raw: { members: { userId: HEX_ID } }, repro: 'D8' },
	{ grammar: 'filter', raw: { members: [{ userId: HEX_ID }] }, repro: 'D8' },
	{ grammar: 'update', raw: { $set: { 'lines.0.productId': HEX_ID } }, repro: 'D9' },
	{ grammar: 'update', raw: { $set: { 'lines.0': { productId: HEX_ID } } }, repro: 'D9' },
	{ grammar: 'filter', raw: { 'lines.0.productId': HEX_ID }, repro: 'D9' },
	{ grammar: 'update', raw: { $pullAll: { memberIds: [HEX_ID] } }, repro: 'D10' },
	{ grammar: 'filter', raw: { $nor: [{ 'author.name': 'x' }] }, repro: 'D11' },
	{ grammar: 'filter', raw: { $and: [{ $expr: { $eq: ['$ownerId', HEX_ID] } }] }, repro: 'D12' },
	{ grammar: 'filter', raw: { '_id': 'X', 'data.vip.tier': 'gold', 'tags': ['vip'] }, repro: 'D13' },
	{ grammar: 'update', raw: { $set: { organization: 'B' } }, repro: 'D14' },
	{ grammar: 'update', raw: { $unset: { organization: '' } }, repro: 'D14' },
	{ grammar: 'filter', raw: { name: 'n', organization: 'B' }, repro: 'D14' },
	{ grammar: 'update', raw: { $push: { approvalEditors: 'u' } }, repro: 'D15' },
	{ grammar: 'update', raw: { $set: { 'approvalEditors.0.user': 'u' } }, repro: 'D15' },
	{ grammar: 'update', raw: { $rename: { x: 'status' } }, repro: 'D15' },
	{ grammar: 'filter', raw: { organization: { $in: ['B'] } }, repro: 'D16' },
	{ grammar: 'filter', raw: { ref: { $in: [{ name: 'x' }] } }, repro: 'D18' }
];

/** The repros a parse refuses, each with its code. */
export const INVALID_SEEDS: readonly InvalidClause[] = [
	{ code: 'MixedOperators', grammar: 'filter', raw: { a: { $eq: 2, b: 1 } } },
	{ code: 'MixedOperators', grammar: 'filter', raw: { a: { $eq: 2, b: 1 } } },
	{ code: 'OperatorSegment', grammar: 'filter', raw: { 'author.$where': 'this.email.length > 3' } },
	{ code: 'OperatorSegment', grammar: 'filter', raw: { 'a.$expr': 1 } },
	{ code: 'UnsafeKey', grammar: 'filter', raw: JSON.parse('{"__proto__": {"name": "x"}}') },
	{ code: 'EmptySegment', grammar: 'filter', raw: { 'token.': 'x' } },
	{ code: 'MalformedIndex', grammar: 'filter', raw: { 'keys.00': 'x' } },
	{ code: 'OperatorSegment', grammar: 'update', raw: { $set: { 'a.$where': 1 } } },
	{ code: 'UnsafeKey', grammar: 'update', raw: { $set: { constructor: 'x', name: 'After' } } },
	{ code: 'PathConflict', grammar: 'update', raw: { $set: { region: 'e' }, $setOnInsert: { region: 'w' } } },
	{ arrayFilters: [{ 'e.sku': 'a' }], code: 'MissingArrayFilter', grammar: 'update', raw: { $set: { 'lines.$[f].qty': 1 } } }
];
