/**
 * Starts a throwaway mongod for the probe spec here: `MONGOD_BIN` is a mongod binary, `MONGODB_DRIVER` the directory of
 * a `mongodb` driver package (with its `bson`). Neither is a dependency of mongo-typed. Its dbpath is removed on stop.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface Mongod {
	bson: any,
	client: any,
	db: any,
	stop(): Promise<void>
}

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer();

		server.listen(0, () => {
			const { port } = server.address() as { port: number };

			server.close(() => resolve(port));
		});
	});
}

function required(name: string): string {
	const value = process.env[name];

	if (!value) throw new Error(`${name} must be set`);

	return value;
}

export async function startMongod(): Promise<Mongod> {
	const driverDir = required('MONGODB_DRIVER');
	const { MongoClient } = await import(pathToFileURL(join(driverDir, 'lib', 'index.js')).href);
	const bson = await import(pathToFileURL(join(driverDir, '..', 'bson', 'lib', 'bson.cjs')).href);
	const port = await freePort();
	const dbpath = mkdtempSync(join(tmpdir(), 'mongo-typed-probe-'));
	const child = spawn(required('MONGOD_BIN'), ['--dbpath', dbpath, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
	const client = new MongoClient(`mongodb://127.0.0.1:${port}`, { serverSelectionTimeoutMS: 30_000 });

	try {
		await client.connect();
	} catch (error) {
		child.kill();
		await once(child, 'exit');
		rmSync(dbpath, { force: true, recursive: true });
		throw error;
	}

	return {
		bson: bson.default ?? bson,
		client,
		db: client.db('probe'),
		async stop() {
			await client.close();
			child.kill();
			await once(child, 'exit');
			rmSync(dbpath, { force: true, maxRetries: 5, recursive: true });
		}
	};
}
