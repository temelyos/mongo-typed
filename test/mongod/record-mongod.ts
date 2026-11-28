/**
 * Records what mongod answers for each probe of cases.ts into recorded.json: accepted (with the row an upsert seeds),
 * or its error. Needs MONGOD_BIN and MONGODB_DRIVER (see mongod.ts). With `--later`, only later-cases.ts's probes are
 * asked again, and the others' records kept.
 * Run: npx tsx --tsconfig ./tsconfig.build.json test/mongod/record-mongod.ts [--later]
 */
import { readFileSync, writeFileSync } from 'node:fs';

import type { Recorded } from '../fixture-codec.js';

import { decodeFixture, encodeFixture } from '../fixture-codec.js';
import { probeCases } from './cases.js';
import { laterProbes } from './later-cases.js';
import { startMongod } from './mongod.js';
import { moreProbes } from './more-cases.js';

const mongod = await startMongod();
const { db } = mongod;
const docs = db.collection('docs');

await docs.insertOne({ _id: 1, a: [1, 2], body: 'x y', lines: [{ qty: 1, sku: 'a' }], loc: { coordinates: [1, 2], type: 'Point' }, pt: [1, 2] });
await docs.createIndex({ loc: '2dsphere' });
await docs.createIndex({ pt: '2d' });
await docs.createIndex({ body: 'text' });

const empty = db.collection('empty');
const seeds = db.collection('seeds');
const inserts = db.collection('inserts');

async function outcome(run: () => Promise<unknown>): Promise<Recorded> {
	try {
		return { ok: await run() };
	} catch (error) {
		const { code, message } = error as { code?: number, message: string };

		return { ...(code !== undefined && { code }), error: message };
	}
}

const info = await db.command({ buildInfo: 1 });
const earlier = [...probeCases(mongod.bson), ...moreProbes(mongod.bson)];
const isLaterOnly = process.argv.includes('--later');
const recorded: unknown[] = isLaterOnly
	? (decodeFixture(readFileSync(new URL('recorded.json', import.meta.url), 'utf8')) as { cases: unknown[] }).cases.slice(0, earlier.length)
	: [];

for (const probe of [...(isLaterOnly ? [] : earlier), ...laterProbes(mongod.bson)]) {
	const result = await outcome(async () => {
		switch (probe.grammar) {
			case 'applied': {
				await seeds.insertOne({ _id: 1, a: 1, b: 2 });
				await seeds.updateOne({ _id: 1 }, probe.raw);
				const row = await seeds.findOne({});
				await seeds.deleteMany({});
				return row ?? null;
			}
			case 'document':
				// A copy: the driver adds an `_id` to the object it inserts, which the record would keep.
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
			case 'upsert':
				await seeds.updateOne({}, probe.raw, { upsert: true });
				await seeds.deleteMany({});
				return true;
			case 'update':
				// The command itself: the driver refuses some updates before sending them.
				{
					const reply = await db.command({ update: 'docs', updates: [{ q: { _id: -1 }, u: probe.raw, ...(probe.arrayFilters && { arrayFilters: probe.arrayFilters }) }] });
					const [writeError] = reply.writeErrors ?? [];

					if (writeError) throw Object.assign(new Error(writeError.errmsg), { code: writeError.code });
				}
				return true;
		}
	});

	recorded.push({ grammar: probe.grammar, input: probe.raw, name: probe.name, outcome: result, ...('arrayFilters' in probe && probe.arrayFilters && { arrayFilters: probe.arrayFilters }) });
}

writeFileSync(new URL('recorded.json', import.meta.url), `${encodeFixture({ cases: recorded, version: info.version })}\n`);
console.log(`mongod ${info.version}: ${recorded.length} probes, ${recorded.filter(entry => 'error' in (entry as { outcome: object }).outcome).length} refused`);
await mongod.stop();
