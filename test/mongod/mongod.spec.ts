/**
 * Each clause of cases.ts and more-cases.ts is read as mongod 8.0.17 read it (recorded by record-mongod.ts): accepted
 * or refused alike, and an upsert seeding the same row. Every other case falls under a named difference, and a named
 * difference no case falls under fails, so none outlives its cause.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import type { ClauseErrorCode } from '../../src/clauses/errors.js';
import type { Recorded } from '../fixture-codec.js';

import { equalityPins, isClauseError, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate } from '../../src/clauses/index.js';
import { isSameClause } from '../../src/testing/index.js';
import { decodeFixture } from '../fixture-codec.js';

type Answer = { code: ClauseErrorCode, error: string } | { ok: unknown };

interface Probe {
	arrayFilters?: readonly object[],
	grammar: 'document' | 'expression' | 'filter' | 'projection' | 'seed' | 'update',
	input: unknown,
	name: string,
	outcome: Recorded
}

/** The refusals decided for the parse, beyond mongod's: mixed operator objects (Q1), unsafe and `$` keys and segments (Q2). */
const DECIDED: readonly ClauseErrorCode[] = ['EmptySegment', 'MixedOperators', 'OperatorSegment', 'PositionalInFilter', 'UnsafeKey'];

const { cases, version } = decodeFixture(readFileSync(new URL('recorded.json', import.meta.url), 'utf8')) as { cases: Probe[], version: string };

/** A difference from what mongod answered, by name: whether it explains one probe. */
const differences: Readonly<Record<string, (probe: Probe, next: Answer) => boolean>> = {
	// $fill is refused in an update though mongod takes it: no update documents it.
	'$fill kept out of updates': ({ input }, next) => JSON.stringify(input).includes('$fill') && 'code' in next && next.code === 'PipelineStage',
	// mongod writes an expression's operator back as an object holding a list, two levels each, so 100 nested operators
	// pass its 200-level limit; the cap counts each once.
	'an expression nested 100 operators deep': ({ grammar, outcome }, next) => grammar === 'expression' && 'error' in outcome && /exceeds the limit of 200 levels/.test(outcome.error) && 'ok' in next,
	// Q1 and Q2: refused at parse though mongod takes them.
	'decided refusals (Q1–Q2)': ({ outcome }, next) => 'ok' in outcome && 'code' in next && DECIDED.includes(next.code),
	// mongod refuses these for what the query or the stage around them lacks, which a parse of the clause can't see.
	'needs a context the clause has no part in': ({ input, outcome }, next) => 'error' in outcome && 'ok' in next
		&& /requires text score metadata|\$geoNear (distance|point) metadata|sortKey|SEARCH_META|Failed to produce a solution for TEXT under OR|error processing query/.test(outcome.error) && !!input,
	// Every grammar stops at 100 levels, the limit MongoDB documents; mongod itself goes to 180 or 200.
	'past the nesting cap of 100 levels': ({ outcome }, next) => 'ok' in outcome && 'code' in next && next.code === 'NestingDepth'
};

function answer(probe: Probe): Answer {
	try {
		switch (probe.grammar) {
			case 'document':
				parseDocument(probe.input);
				break;
			case 'expression':
				parseExpression(probe.input);
				break;
			case 'filter':
				parseFilter(probe.input);
				break;
			case 'projection':
				parseProjection(probe.input);
				break;
			case 'seed': return { ok: seededRow(probe.input) };
			case 'update':
				parseUpdate(probe.input, { arrayFilters: probe.arrayFilters });
				break;
		}

		return { ok: true };
	} catch (error) {
		if (!isClauseError(error)) throw error;
		return { code: error.code, error: error.message };
	}
}

function isSame(probe: Probe, next: Answer): boolean {
	if ('ok' in probe.outcome !== 'ok' in next) return false;
	if (probe.grammar !== 'seed' || !('ok' in next) || !('ok' in probe.outcome)) return true;

	return isSameClause(next.ok, probe.outcome.ok, { prototypes: false });
}

/** The row an upsert into an empty collection seeds from `filter`, built from its pins. */
function seededRow(filter: unknown): Record<string, unknown> {
	const row: Record<string, unknown> = {};

	for (const { path, value } of equalityPins(parseFilter(filter), 'mongoSeed')) {
		const segments = path.raw.split('.');
		let at = row;

		for (const segment of segments.slice(0, -1)) at = (at[segment] ??= {}) as Record<string, unknown>;
		at[segments.at(-1)!] = value;
	}

	delete row['_id'];

	return row;
}

describe(`mongod ${version}: what the parsers accept and refuse`, () => {
	it('reads each probe as mongod does, or by a named difference', () => {
		const explained: Record<string, string[]> = Object.fromEntries(Object.keys(differences).map(name => [name, []]));
		const unexplained: string[] = [];

		for (const probe of cases) {
			const next = answer(probe);

			if (isSame(probe, next)) continue;

			const difference = Object.entries(differences).find(([, explains]) => explains(probe, next));

			if (difference) explained[difference[0]]!.push(`${probe.grammar}: ${probe.name}`);
			else unexplained.push(`${probe.grammar}: ${probe.name}: mongod ${JSON.stringify(probe.outcome)}, parse ${JSON.stringify(next)}`);
		}

		assert.deepEqual(unexplained, [], unexplained.join('\n'));

		for (const [name, probes] of Object.entries(explained)) assert.ok(probes.length > 0, `the difference '${name}' explains no probe`);
	});
});
