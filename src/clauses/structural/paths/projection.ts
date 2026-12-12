/** `mapPaths` for a projection: its paths, its `$elemMatch`es' fields and the paths its expressions read. */
import type { ProjectionEntry, ProjectionTree } from '../../projection/nodes.js';
import type { Mapping } from './shared.js';

import { ClauseError } from '../../errors.js';
import { serializeExpression } from '../../expression/serialize.js';
import { FieldPath, parsePath } from '../../path.js';
import { assertNoCollision, assertStageFieldPath, collisionPathOf, keepsField, ModeLeaf, projectionMode } from '../../projection/parse.js';
import { PathTrie } from '../../shared/path-trie.js';
import { mapExpressionPaths } from '../expressions.js';
import { mapElementMatch } from './filter.js';
import { elementSpace, gatherReads, referenceTranslate, refused, rootTranslate, texts, touch } from './shared.js';

function mapProjectionEntry(entry: ProjectionEntry, mapping: Mapping, path: FieldPath): ProjectionEntry {
	switch (entry.kind) {
		case 'elemMatch': {
			if (path.segments.length > 1) throw new ClauseError('InvalidClause', path.raw, 'Cannot use $elemMatch projection on a nested field.');

			const match = mapElementMatch(entry.match, elementSpace(mapping, entry.path, path, texts(path)), undefined, undefined, mapping);

			return match === entry.match && path === entry.path ? entry : { ...entry, key: path === entry.path ? entry.key : path.raw, match, path };
		}
		case 'expression': {
			gatherReads(entry.expression, mapping);

			const expression = mapExpressionPaths(entry.expression, referenceTranslate(mapping));

			return expression === entry.expression && path === entry.path ? entry : { ...entry, expression, key: path === entry.path ? entry.key : path.raw, path };
		}
		default: return path === entry.path ? entry : { ...entry, key: path.raw, path };
	}
}

export function mapProjectionPaths(projection: ProjectionTree, mapping: Mapping): ProjectionTree {
	const isStage = projection.grammar === 'aggregation';
	// A stage's field paths are checked as the stage checks them, before they are read.
	const translate = isStage ? rootTranslate(mapping, 'expression', true, raw => assertStageFieldPath('$project', raw)) : rootTranslate(mapping, 'projection');
	const leaves = (entry: ProjectionEntry): ProjectionEntry[] => (entry.kind === 'nested' ? entry.entries.flatMap(leaves) : [entry]);
	const isIdPath = (raw: string) => raw === '_id' || raw.startsWith('_id.');
	const onto = mapping.renames.find(({ from, to }) => isIdPath(to) && !isIdPath(from));

	// The row's `_id` stays: what is renamed into it, no projection can show apart from it.
	if (onto) throw refused(onto.to, `Every row keeps its own _id: the rename of '${onto.from || 'the row'}' to '${onto.to}' moves data into it`);

	// No exclusion confines what it shows to the row moved below a prefix: the rest of the row is shown too.
	if (projection.mode === 'exclusion' && mapping.renames.some(({ from }) => from === '')) throw refused('', 'An exclusion projection shows every field it doesn\'t name: below a prefix of the whole row, it would show the rest of the row too');

	const idPath = parsePath('_id', isStage ? 'expression' : 'projection');
	const movedId = translate(idPath);
	// An inclusion shows `_id` unless a path at or below it says otherwise.
	const isIdShown = projection.mode === 'inclusion' && !projection.entries.flatMap(leaves).some(leaf => isIdPath(collisionPathOf(leaf.path)));

	if (isIdShown) touch(mapping, 'shown', idPath);

	const entries = projection.entries.flatMap((entry) => {
		const each = leaves(entry);

		// What a computed path shows is its expression's, which its references say.
		for (const leaf of each) if (leaf.kind !== 'expression' && leaf.kind !== 'meta') touch(mapping, 'shown', leaf.path);

		// `_id` renamed: a flag its new place takes by the mode alone (hidden in an inclusion, shown in an exclusion) drops out.
		if (movedId && entry.kind === 'flag' && entry.path.raw === '_id' && keepsField(entry.value) === (projection.mode === 'exclusion')) return [];

		const mapped = each.map(leaf => mapProjectionEntry(leaf, mapping, translate(leaf.path) ?? leaf.path));

		if (mapped.every((leaf, index) => leaf === each[index])) return [entry];
		// A nested entry whose leaves change is written as dotted keys, one per leaf.
		if (entry.kind === 'nested') return mapped.map(leaf => (leaf.key === leaf.path.raw ? leaf : { ...leaf, key: leaf.path.raw }));

		return mapped;
	});

	if (movedId) {
		// An `_id` shown by default shows at its new place; the row's own `_id`, no counterpart of what was shown, is hidden.
		const shown: ProjectionEntry[] = isIdShown ? [{ key: movedId.raw, kind: 'flag', path: movedId, value: 1 }] : [];

		entries.unshift({ key: '_id', kind: 'flag', path: idPath, value: 0 }, ...shown);
	}

	if (entries.length === projection.entries.length && entries.every((entry, index) => entry === projection.entries[index])) return projection;

	const collisions = new PathTrie();
	const modeLeaves: ModeLeaf[] = [];

	for (const leaf of entries.flatMap(leaves)) {
		const field = collisionPathOf(leaf.path);

		if (isStage) assertStageFieldPath('$project', leaf.path.raw);
		assertNoCollision(isStage ? 'Invalid $project :: caused by :: ' : '', collisions, field);
		collisions.add(field);
		modeLeaves.push(modeLeafOf(leaf));
	}

	// A move of `_id` may change what decides the mode: it is read again, as the parse reads it.
	return { ...projection, entries, mode: projectionMode(modeLeaves, isStage) };
}

/** `leaf` as the projection mode rules read it, as the parse reads it. */
function modeLeafOf(leaf: ProjectionEntry): ModeLeaf {
	switch (leaf.kind) {
		case 'expression': return { given: serializeExpression(leaf.expression), path: leaf.path, role: 'computed' };
		case 'flag': return { given: leaf.value, path: leaf.path, role: keepsField(leaf.value) ? 'included' : 'excluded' };
		default: return { given: undefined, path: leaf.path, role: 'neutral' };
	}
}
