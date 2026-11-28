/** Probes added after the first recording, appended so the earlier ones keep their places in recorded.json. */
import type { ProbeCase } from './cases.js';

const point = { $geometry: { coordinates: [1, 2], type: 'Point' } };

export function laterProbes(bson: any): ProbeCase[] {
	const filters: [string, unknown][] = [
		['$near under a $or of one arm', { $or: [{ loc: { $near: point } }] }],
		['$near under $and of a $or of one arm', { $and: [{ $or: [{ loc: { $near: point } }] }] }],
		['$text under a $or of one arm', { $or: [{ $or: [{ $text: { $search: 'x' } }] }] }],
		['$near under $nor of one arm', { $nor: [{ loc: { $near: point } }] }]
	];
	const expressions: [string, unknown][] = [];
	const updates: [string, unknown, object[]?][] = [];
	const projections: [string, unknown][] = [];
	const documents: [string, unknown][] = [];
	const seeds: [string, unknown][] = [];

	void bson;

	return [
		...filters.map(([name, raw]) => ({ grammar: 'filter' as const, name, raw })),
		...expressions.map(([name, raw]) => ({ grammar: 'expression' as const, name, raw })),
		...updates.map(([name, raw, arrayFilters]) => ({ ...(arrayFilters && { arrayFilters }), grammar: 'update' as const, name, raw })),
		...projections.map(([name, raw]) => ({ grammar: 'projection' as const, name, raw })),
		...documents.map(([name, raw]) => ({ grammar: 'document' as const, name, raw })),
		...seeds.map(([name, raw]) => ({ grammar: 'seed' as const, name, raw }))
	];
}
