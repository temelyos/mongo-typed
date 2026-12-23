/**
 * The package as published: built by tsc as `npm run build` builds it, into a package of its own beside the repo's
 * node_modules (so `zod` and `fast-check` resolve), and imported by name through its `exports`.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface BuiltPackage {
	readonly dir: string,
	/** Imports `specifier` as a module inside the package does. */
	load(specifier: string): Promise<Record<string, unknown>>,
	remove(): void
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

/** Builds the package. `installed` puts the repo's copy of a package under another name inside it: `{ 'fast-check': 'fast-check-4' }`. */
export async function buildPackage(installed: Readonly<Record<string, string>> = {}): Promise<BuiltPackage> {
	const cache = join(ROOT, 'node_modules', '.cache');

	mkdirSync(cache, { recursive: true });

	const dir = mkdtempSync(join(cache, 'mongo-typed-built-'));
	const remove = () => rmSync(dir, { force: true, recursive: true });

	try {
		execFileSync(process.execPath, [TSC, '--project', join(ROOT, 'tsconfig.build.json'), '--outDir', join(dir, 'dist')], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
		copyFileSync(join(ROOT, 'package.json'), join(dir, 'package.json'));

		for (const [name, source] of Object.entries(installed)) {
			mkdirSync(join(dir, 'node_modules'), { recursive: true });
			symlinkSync(join(ROOT, 'node_modules', source), join(dir, 'node_modules', name), 'junction');
		}

		// A module inside the package, so its imports by the package's name resolve through `exports`.
		writeFileSync(join(dir, 'load.mjs'), 'export const load = specifier => import(specifier);\n');

		const { load } = await import(pathToFileURL(join(dir, 'load.mjs')).href) as Pick<BuiltPackage, 'load'>;

		return { dir, load, remove };
	} catch (error) {
		remove();
		throw error;
	}
}
