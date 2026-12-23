/**
 * The package's entries as published: built by tsc as `npm run build` builds them, into a package of its own beside
 * the repo's node_modules (so `zod` and `fast-check` resolve), and imported by name through its `exports`. The root
 * entry is what a browser bundles, so its runtime graph must reach no clause or zod module.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as sourceClauses from '../src/clauses/index.js';
import * as sourceZod from '../src/zod/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The root entry's runtime exports: the builders and the constants of the types, nothing of the clause library. */
const ROOT_NAMES = ['$SCHEMA', 'BsonType', 'BsonTypeNumeric', 'DRAFT', 'FindBuilder', 'FindByIdBuilder', 'JsonSchemaType', 'Pipeline', 'PipelineBuilder', 'UpdatePipeline', 'UpdatePipelineBuilder', 'pipeline', 'updatePipeline'];

let pkg: string;
let load: (specifier: string) => Promise<Record<string, unknown>>;

/** Every module `entry` reaches by a static or dynamic import, relative to `dist`; a bare specifier as itself. */
function runtimeGraph(entry: string): Set<string> {
	const dist = join(pkg, 'dist');
	const seen = new Set<string>();
	const pending = [entry];

	while (pending.length > 0) {
		const file = pending.pop()!;
		const name = relative(dist, file).split(sep).join('/');

		if (seen.has(name)) continue;
		seen.add(name);

		const text = readFileSync(file, 'utf8');
		const specifiers = [
			...text.matchAll(/^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/gm),
			...text.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm),
			...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)
		].map(([, specifier]) => specifier!);

		for (const specifier of specifiers) {
			if (specifier.startsWith('.')) pending.push(resolve(dirname(file), specifier));
			else seen.add(specifier);
		}
	}

	return seen;
}

function runtimeNames(module: object): string[] {
	return Object.keys(module).sort();
}

describe('the package entries', () => {
	before(() => {
		const cache = join(ROOT, 'node_modules', '.cache');

		mkdirSync(cache, { recursive: true });
		pkg = mkdtempSync(join(cache, 'mongo-typed-entries-'));
		execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--project', join(ROOT, 'tsconfig.build.json'), '--outDir', join(pkg, 'dist')], { cwd: ROOT, stdio: 'pipe' });
		copyFileSync(join(ROOT, 'package.json'), join(pkg, 'package.json'));
		// A module inside the package, so its imports by the package's name resolve through `exports`.
		writeFileSync(join(pkg, 'load.mjs'), 'export const load = specifier => import(specifier);\n');
	});

	before(async () => {
		({ load } = await import(pathToFileURL(join(pkg, 'load.mjs')).href) as { load: typeof load });
	});

	after(() => rmSync(pkg, { force: true, recursive: true }));

	it('the root entry\'s runtime graph reaches no clause or zod module, nor any package', () => {
		const graph = runtimeGraph(join(pkg, 'dist', 'index.js'));
		const reached = [...graph].filter(name => name.startsWith('clauses/') || name.startsWith('zod/') || !name.endsWith('.js'));

		assert.ok(graph.has('pipeline/pipeline.js') && graph.has('query/find.js'), 'the walk follows the root\'s imports');
		assert.deepEqual(reached, []);
	});

	it('the walk sees a clause module where one is reached', () => {
		const graph = runtimeGraph(join(pkg, 'dist', 'zod', 'index.js'));

		assert.ok(graph.has('clauses/index.js') && graph.has('zod'));
	});

	it('mongo-typed holds the types\' helpers alone', async () => {
		const root = await load('mongo-typed');

		assert.deepEqual(runtimeNames(root), [...ROOT_NAMES].sort());
		assert.deepEqual(runtimeNames(root).filter(name => name in sourceClauses || name in sourceZod), []);
	});

	it('mongo-typed/clauses is the clause library', async () => {
		const clauses = await load('mongo-typed/clauses');

		assert.deepEqual(runtimeNames(clauses), runtimeNames(sourceClauses));
		for (const name of ['parseFilter', 'parseUpdate', 'serialize', 'mapValues', 'isClauseError', 'ClauseError', 'MAX_DEPTH']) assert.ok(name in clauses, name);
	});

	it('mongo-typed/clauses/zod is the zod library', async () => {
		const zod = await load('mongo-typed/clauses/zod');

		assert.deepEqual(runtimeNames(zod), runtimeNames(sourceZod));
		for (const name of ['filterCodec', 'modelClauses', 'pathSpace']) assert.ok(name in zod, name);
	});

	it('mongo-typed/testing still resolves', async () => {
		const testing = await load('mongo-typed/testing');

		for (const name of ['arbFilter', 'differentialAsync', 'isSameClause', 'cloneClause']) assert.ok(name in testing, name);
	});

	it('mongo-typed/zod no longer resolves', async () => {
		await assert.rejects(load('mongo-typed/zod'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
	});
});
