/**
 * filterCodec against 1.x's objFilter (copied beside this spec from b3c3749): on the same model, options and filters,
 * each answers alike, or differs by a named difference. A named difference no filter falls under fails.
 */
import fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import type { ClauseErrorCode } from '../../src/clauses/errors.js';

import { isClauseError, parseFilter } from '../../src/clauses/index.js';
import { arbFilter, arbInvalid, INVALID_SEEDS, isSameClause, VALID_SEEDS } from '../../src/testing/index.js';
import { pathSpace } from '../../src/zod/clauses.js';
import { filterCodec } from '../../src/zod/filter-codec.js';
import { objFilter } from './obj-filter.js';

type Outcome = { data: unknown, ok: true } | { messages: string[], ok: false };

const isoDate = z.codec(z.iso.datetime(), z.date(), { decode: value => new Date(value), encode: date => date.toISOString() });

const model = z.object({
	config: z.object({ password: z.string(), theme: z.string() }),
	createdAt: isoDate,
	lines: z.array(z.object({ at: z.date(), qty: z.number() })),
	name: z.string(),
	owner: z.object({ _id: z.string(), name: z.string() }),
	tags: z.array(z.string())
});

const FORBIDDEN = ['config.password', 'owner'] as const;

const OPTIONS = [{}, { untrusted: true }, { forbidden: true }, { forbidden: true, untrusted: true }] as const;

/** The parse refusals decided beyond mongod's (Q1–Q2). */
const DECIDED: readonly ClauseErrorCode[] = ['EmptySegment', 'MixedOperators', 'OperatorSegment', 'PositionalInFilter', 'UnknownOperator', 'UnsafeKey'];

/** mongod 8.0's operand, arity, depth and variable rules, from the tables. */
const TABLE_CHECKS: readonly ClauseErrorCode[] = ['InvalidClause', 'InvalidIdentifier', 'InvalidOperand', 'MalformedIndex', 'MatchedTwice', 'NestingDepth', 'UndefinedVariable'];

const values = fc.oneof(
	fc.constantFrom('2026-10-01T00:00:00.000Z', 'not a date', 'x', ''),
	fc.date({ max: new Date('2100-01-01'), min: new Date('2000-01-01'), noInvalidDate: true }),
	fc.integer({ max: 9, min: -9 }),
	fc.constant(null),
	fc.record({ password: fc.constant('p'), theme: fc.constant('t') }),
	fc.record({ at: fc.constant('2026-10-01T00:00:00.000Z'), qty: fc.integer({ max: 3, min: 0 }) })
);

/** Whether `value` holds a BSON value (a `_bsontype` on its prototype) at any depth. */
function holdsBson(value: unknown): boolean {
	if (value === null || typeof value !== 'object') return false;
	if (typeof (value as { _bsontype?: unknown })._bsontype === 'string') return true;

	return Object.values(value).some(holdsBson);
}

function outcome(schema: z.ZodType, filter: unknown): Outcome {
	const result = schema.safeParse(filter);

	return result.success ? { data: result.data, ok: true } : { messages: result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`), ok: false };
}

/** The code the clause parse refuses `filter` with, and where. */
function refusal(filter: unknown): undefined | { code: ClauseErrorCode, path: string } {
	try {
		parseFilter(filter);
		return undefined;
	} catch (error) {
		return isClauseError(error) ? { code: error.code, path: error.path } : undefined;
	}
}

/** Refused by the clause parse with one of `codes`, in the parse's words. */
const parseRefuses = (codes: readonly ClauseErrorCode[]) => (filter: unknown, _old: Outcome, next: Outcome) => {
	const refused = refusal(filter);

	return !next.ok && !!refused && codes.includes(refused.code) && next.messages.length === 1;
};

const differences: Readonly<Record<string, (filter: unknown, old: Outcome, next: Outcome) => boolean>> = {
	// 1.x walked a BSON value's own properties as a document's fields and named each below a forbidden path.
	'a BSON value read as one value': (filter, old, next) => !old.ok && !next.ok && holdsBson(filter) && next.messages.every(message => old.messages.includes(message)),
	'a decided parse refusal (Q1–Q2)': parseRefuses(DECIDED),
	'a table check (mongod 8.0)': parseRefuses(TABLE_CHECKS),
	'the forbiddenFields option renamed forbiddenPaths': (_, old, next) => !old.ok && !next.ok
		&& isSameClause(old.messages.map(message => message.replace('forbiddenFields', 'forbiddenPaths')), next.messages)
};

/** Run first, so a top-level `__proto__` is never read as a decided refusal of another key. */
const topLevelProto = (filter: unknown, old: Outcome, next: Outcome) => old.ok && !next.ok && refusal(filter)?.path === '__proto__';

describe('filterCodec against 1.x objFilter', () => {
	it('answers as 1.x did, or by a named difference', () => {
		const explained: Record<string, number> = Object.fromEntries([...Object.keys(differences), 'a top-level __proto__'].map(name => [name, 0]));
		const unexplained: string[] = [];
		const filters = [
			...fc.sample(arbFilter({ paths: pathSpace(model), values }), { numRuns: 1500, seed: 7 }),
			...fc.sample(arbInvalid().filter(({ grammar }) => grammar === 'filter').map(({ raw }) => raw), { numRuns: 300, seed: 7 }),
			...VALID_SEEDS.filter(({ grammar }) => grammar === 'filter').map(({ raw }) => raw),
			...INVALID_SEEDS.filter(({ grammar }) => grammar === 'filter').map(({ raw }) => raw),
			JSON.parse('{"__proto__": {"name": "x"}}') as unknown,
			{ $text: { $search: 'x' } },
			{ $expr: { $eq: ['$name', 'x'] } },
			{ 'owner.name': 'x' },
			{ config: { password: 'p', theme: 't' } },
			{ 'createdAt': { $gte: '2026-10-01T00:00:00.000Z' }, 'lines.at': '2026-10-01T00:00:00.000Z' }
		];

		for (const filter of filters) {
			for (const option of OPTIONS) {
				const forbidden = 'forbidden' in option ? FORBIDDEN : undefined;
				const isUntrusted = 'untrusted' in option;
				const old = outcome(objFilter(model, { forbiddenFields: forbidden as never, untrusted: isUntrusted }), filter);
				const next = outcome(filterCodec(model, { forbiddenPaths: forbidden as never, untrusted: isUntrusted }), filter);

				if (old.ok ? next.ok && isSameClause(next.data, old.data, { prototypes: false }) : !next.ok && isSameClause(next.messages, old.messages)) continue;

				const name = topLevelProto(filter, old, next) ? 'a top-level __proto__' : Object.entries(differences).find(([, explains]) => explains(filter, old, next))?.[0];

				if (name) explained[name]!++;
				else unexplained.push(`${JSON.stringify(filter)} ${JSON.stringify(option)}: 1.x ${JSON.stringify(old)}, 2.0 ${JSON.stringify(next)}`);
			}
		}

		assert.deepEqual(unexplained.slice(0, 20), [], `${unexplained.length} unexplained`);

		for (const [name, count] of Object.entries(explained)) assert.ok(count > 0, `the difference '${name}' explains no filter`);
	});
});
