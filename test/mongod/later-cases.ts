/** Probes added after the first recording, appended so the earlier ones keep their places in recorded.json. */
import type { ProbeCase } from './cases.js';

import { ordered } from './cases.js';

const point = { $geometry: { coordinates: [1, 2], type: 'Point' } };
const refWithField = () => ordered(['$ref', 'c'], ['$id', 1], ['x', 1]);
const refWithDb = () => ordered(['$ref', 'c'], ['$id', 1], ['$db', 'd']);

export function laterProbes(bson: any): ProbeCase[] {
	const filters: [string, unknown][] = [
		['$near under a $or of one arm', { $or: [{ loc: { $near: point } }] }],
		['$near under $and of a $or of one arm', { $and: [{ $or: [{ loc: { $near: point } }] }] }],
		['$text under a $or of one arm', { $or: [{ $or: [{ $text: { $search: 'x' } }] }] }],
		['$near under $nor of one arm', { $nor: [{ loc: { $near: point } }] }],
		['DBRef with a field of its own', { ref: refWithField() }],
		['DBRef with $db', { ref: refWithDb() }]
	];
	const expressions: [string, unknown][] = [];
	const updates: [string, unknown, object[]?][] = [
		['$set DBRef with a field of its own', { $set: { ref: refWithField() } }],
		['$set DBRef with $db', { $set: { ref: refWithDb() } }]
	];
	const projections: [string, unknown][] = [];
	const documents: [string, unknown][] = [
		['DBRef with a field of its own', { ref: refWithField() }],
		['DBRef with $db', { ref: refWithDb() }]
	];
	const { Decimal128, Long } = bson;
	const seeds: [string, unknown][] = [
		['$in of Long 2^53 + 1 and the double 2^53', { n: { $in: [Long.fromString('9007199254740993'), 9_007_199_254_740_992] } }],
		['$in of Decimal128 0.1 and the double 0.1', { n: { $in: [Decimal128.fromString('0.1'), 0.1] } }],
		['$or of Decimal128 2^53 + 1 and Long 2^53', { $or: [{ n: Decimal128.fromString('9007199254740993') }, { n: Long.fromString('9007199254740992') }] }],
		['$in of Decimal128 1.0, Long 1 and 1', { n: { $in: [Decimal128.fromString('1.0'), Long.fromString('1'), 1] } }],
		['$in of Decimal128 0.5, 0.5 and Decimal128 0.50', { n: { $in: [Decimal128.fromString('0.5'), 0.5, Decimal128.fromString('0.50')] } }]
	];

	return [
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name, raw })),
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name, raw })),
		...projections.map(([name, raw]) => ({ grammar: 'projection' as const, name, raw })),
		...documents.map(([name, raw]) => ({ grammar: 'document' as const, name, raw })),
		...seeds.map(([name, raw]) => ({ grammar: 'seed' as const, name, raw }))
	];
}
