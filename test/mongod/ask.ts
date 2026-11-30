/**
 * Sends each probe of cases.ts, more-cases.ts, later-cases.ts and value-key-cases.ts to a running mongod, and gives
 * back what mongod answered: accepted (with the row an upsert seeds, or a pipeline leaves), or its error.
 */
import type { ProbeCase } from './cases.js';
import type { Mongod } from './mongod.js';

import { probeCases } from './cases.js';
import { laterProbes } from './later-cases.js';
import { moreProbes } from './more-cases.js';
import { sampledValueKeyProbes, valueKeyProbes } from './value-key-cases.js';

/** A probe as sent, with mongod's answer and whether sending it left its input as built. */
export interface AskedProbe {
	arrayFilters?: readonly object[],
	grammar: ProbeCase['grammar'],
	input: unknown,
	isUnchanged: boolean,
	name: string,
	outcome: MongodAnswer
}

/** What mongod did with one probe. */
export type MongodAnswer = { code?: number, error: string } | { ok: unknown };

/** Asks `mongod` every probe, in order. */
export async function askAll(mongod: Mongod): Promise<{ probes: AskedProbe[], version: string }> {
	const { db } = mongod;
	const docs = db.collection('docs');
	const empty = db.collection('empty');
	const seeds = db.collection('seeds');
	const inserts = db.collection('inserts');

	await docs.insertOne({ _id: 1, a: [1, 2], body: 'x y', lines: [{ qty: 1, sku: 'a' }], loc: { coordinates: [1, 2], type: 'Point' }, pt: [1, 2] });
	await docs.createIndex({ loc: '2dsphere' });
	await docs.createIndex({ pt: '2d' });
	await docs.createIndex({ body: 'text' });

	const send = async (probe: ProbeCase): Promise<unknown> => {
		switch (probe.grammar) {
			case 'applied': {
				await seeds.insertOne({ _id: 1, a: 1, b: 2 });
				await seeds.updateOne({ _id: 1 }, probe.raw);
				const row = await seeds.findOne({});
				await seeds.deleteMany({});
				return row ?? null;
			}
			case 'document':
				// A copy: the driver adds an `_id` to the object it inserts.
				await inserts.insertOne({ ...(probe.raw as object) });
				await inserts.deleteMany({});
				return true;
			case 'expression':
				await empty.aggregate([{ $project: { _id: 0, x: probe.raw } }]).toArray();
				return true;
			case 'filter':
				await docs.find(probe.raw).toArray();
				return true;
			case 'projection':
				await empty.find({}, { projection: probe.raw }).toArray();
				return true;
			case 'seed': {
				await seeds.updateOne(probe.raw, { $set: { touched: 1 } }, { upsert: true });
				const row = await seeds.findOne({});
				await seeds.deleteMany({});
				const { _id, touched, ...seeded } = row;
				return seeded;
			}
			case 'update': {
				// The command itself: the driver refuses some updates before sending them. A null arrayFilters is sent as given.
				const reply = await db.command({ update: 'docs', updates: [{ q: { _id: -1 }, u: probe.raw, ...(probe.arrayFilters !== undefined && { arrayFilters: probe.arrayFilters }) }] });
				const [writeError] = reply.writeErrors ?? [];

				if (writeError) throw Object.assign(new Error(writeError.errmsg), { code: writeError.code });
				return true;
			}
			case 'upsert':
				await seeds.updateOne({}, probe.raw, { upsert: true });
				await seeds.deleteMany({});
				return true;
		}
	};
	const info = await db.command({ buildInfo: 1 });
	const probes: AskedProbe[] = [];

	for (const probe of [...probeCases(mongod.bson), ...moreProbes(mongod.bson), ...laterProbes(mongod.bson), ...valueKeyProbes(), ...sampledValueKeyProbes()]) {
		const before = spelled(probe.raw);
		let outcome: MongodAnswer;

		try {
			outcome = { ok: asSent(await send(probe)) };
		} catch (error) {
			const { code, message } = error as { code?: number, message: string };

			outcome = { ...(code !== undefined && { code }), error: message };
		}

		probes.push({ ...('arrayFilters' in probe && probe.arrayFilters !== undefined && { arrayFilters: probe.arrayFilters }), grammar: probe.grammar, input: probe.raw, isUnchanged: spelled(probe.raw) === before, name: probe.name, outcome });
	}

	return { probes, version: info.version as string };
}

/** A DBRef mongod gives back, written as the document it is sent as: `$ref`, `$id`, then `$db`. */
function asSent(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(asSent);
	if (value === null || typeof value !== 'object') return value;

	const type = (value as { _bsontype?: unknown })._bsontype;

	if (type === 'DBRef') {
		const ref = value as { collection: string, db?: string, oid: unknown };

		return Object.fromEntries([['$ref', ref.collection], ['$id', ref.oid], ...(ref.db ? [['$db', ref.db]] : [])]);
	}
	if (typeof type === 'string' || value instanceof Date || value instanceof RegExp) return value;

	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, asSent(item)]));
}

/** `value` spelled out, key order included: a BSON value by its class and text, the values JSON has no form for tagged. */
export function spelled(value: unknown): string {
	return JSON.stringify(value, function (this: unknown, key: string, item: unknown) {
		const held = (this as Record<string, unknown> | undefined)?.[key] ?? item;

		if (held === undefined) return '\u0000undefined';
		if (typeof held === 'bigint') return `\u0000bigint ${held}`;
		if (typeof held === 'number' && !Number.isFinite(held)) return `\u0000number ${held}`;
		if (held instanceof RegExp) return `\u0000regex ${String(held)}`;
		if (held instanceof Date) return `\u0000date ${held.toISOString()}`;
		if (held !== null && typeof held === 'object' && typeof (held as { _bsontype?: unknown })._bsontype === 'string') return `\u0000${String((held as { _bsontype: string })._bsontype)} ${String(held)}`;

		return item;
	});
}
