/**
 * filterCodec against 1.x's objFilter (copied beside this spec from b3c3749): on the same model, options and filters,
 * each answers alike, or differs by a named difference. A named difference no filter falls under fails.
 */
import fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import type { ClauseErrorCode } from '../../src/clauses/errors.js';

import { isClauseError } from '../../src/clauses/index.js';
import { arbFilter, arbInvalid, INVALID_SEEDS, isSameClause, VALID_SEEDS } from '../../src/testing/index.js';
import { modelClauses, pathSpace } from '../../src/zod/clauses.js';
import { filterCodec } from '../../src/zod/filter-codec.js';
import { objFilter } from './obj-filter.js';

type Outcome = { data: unknown, ok: true } | { messages: string[], ok: false };

const isoDate = z.codec(z.iso.datetime(), z.date(), { decode: value => new Date(value), encode: date => date.toISOString() });

const model = z.object({
	config: z.object({ password: z.string(), theme: z.string() }),
	createdAt: isoDate,
	labels: z.record(z.string(), z.string()),
	lines: z.array(z.object({ at: z.date(), qty: z.number() })),
	meta: z.json(),
	name: z.string(),
	owner: z.object({ _id: z.string(), name: z.string() }),
	ref: z.object({ $id: z.string(), $ref: z.string() }),
	status: z.union([z.object({ at: isoDate, kind: z.literal('done') }), z.object({ kind: z.literal('open'), note: z.string() })]),
	tags: z.array(z.string())
});

const clauses = modelClauses(model);

const FORBIDDEN = ['config.password', 'owner'] as const;

const OPTIONS = [{}, { untrusted: true }, { forbidden: true }, { forbidden: true, untrusted: true }] as const;

/** The parse refusals decided beyond mongod's (Q1–Q2). */
const DECIDED: readonly ClauseErrorCode[] = ['EmptySegment', 'MixedOperators', 'OperatorSegment', 'PositionalInFilter', 'UnknownOperator', 'UnsafeKey'];

/** mongod 8.0's operand, arity, depth and variable rules, from the tables. */
const TABLE_CHECKS: readonly ClauseErrorCode[] = ['InvalidIdentifier', 'InvalidOperand', 'MalformedIndex', 'MatchedTwice', 'NestingDepth', 'UndefinedVariable'];

/** The clauses mongod refuses whole (its planner, top-level-only operators, path length), by its words. */
const clauseRefusals = /^(Too many geoNear expressions|geo \$near must be top-level expr|Too many text expressions|text expression not allowed in nor|text and geoNear not allowed in same query|\$\w+ can only be applied to the top-level document|FieldPath is too long)$/;

const values = fc.oneof(
	fc.constantFrom('2026-10-01T00:00:00.000Z', 'not a date', 'x', ''),
	fc.date({ max: new Date('2100-01-01'), min: new Date('2000-01-01'), noInvalidDate: true }),
	fc.integer({ max: 9, min: -9 }),
	fc.constant(null),
	fc.record({ password: fc.constant('p'), theme: fc.constant('t') }),
	fc.record({ at: fc.constant('2026-10-01T00:00:00.000Z'), qty: fc.integer({ max: 3, min: 0 }) }),
	fc.constant(Object.fromEntries([['$ref', 'users'], ['$id', 'x']]))
);

/** The own keys of every BSON value (a `_bsontype` on its prototype) `value` holds, at any depth. */
function bsonKeys(value: unknown, found = new Set<string>()): Set<string> {
	if (value === null || typeof value !== 'object') return found;
	if (typeof (value as { _bsontype?: unknown })._bsontype === 'string') {
		for (const key of Object.keys(value)) found.add(key);
		return found;
	}

	for (const item of Object.values(value)) bsonKeys(item, found);

	return found;
}

/**
 * Whether 1.x's extra issues are each a BSON value's own property, below a path both name: 1.x walked such a value
 * as a document and named its properties below a forbidden path.
 */
function bsonPropertiesOnly(filter: unknown, old: Outcome, next: Outcome): boolean {
	if (old.ok || next.ok) return false;

	const keys = bsonKeys(filter);
	const named = new Set(next.messages.map(message => message.slice(0, message.indexOf(': '))));
	const extra = old.messages.filter(message => !next.messages.includes(message));

	return keys.size > 0 && extra.length > 0 && next.messages.every(message => old.messages.includes(message)) && extra.every((message) => {
		const path = message.slice(0, message.indexOf(': '));
		const cut = path.lastIndexOf('.');

		return cut > 0 && keys.has(path.slice(cut + 1)) && named.has(path.slice(0, cut));
	});
}

/** Whether 1.x's extra issues are each at a path comparing a DBRef, which 2.0 leaves as it is. */
function dbRefIssuesOnly(filter: unknown, old: Outcome, next: Outcome): boolean {
	if (old.ok) return false;

	const paths = dbRefPaths(filter);
	const left = [...old.messages];

	for (const message of next.ok ? [] : next.messages) {
		const at = left.indexOf(message);

		if (at < 0) return false;
		left.splice(at, 1);
	}

	return left.length > 0 && left.every((message) => {
		const cut = message.indexOf(': ');

		// A conversion's words: a forbidden-field refusal or a parse refusal at the same path is no such issue.
		return paths.has(message.slice(0, cut)) && /^(Invalid ISO datetime|Invalid input)/.test(message.slice(cut + 2));
	});
}

/** The paths of `filter` comparing a DBRef, bare or under an operator, through logical arms. */
function dbRefPaths(filter: unknown, found = new Set<string>()): Set<string> {
	if (filter === null || typeof filter !== 'object') return found;

	const isRef = (value: unknown) => value !== null && typeof value === 'object' && Object.keys(value).join() === '$ref,$id';

	for (const [key, value] of Object.entries(filter)) {
		if (Array.isArray(value) && key.startsWith('$')) {
			for (const arm of value) dbRefPaths(arm, found);
		} else if (!key.startsWith('$') && (isRef(value) || (value !== null && typeof value === 'object' && Object.values(value).some(operand => isRef(operand) || (Array.isArray(operand) && operand.some(isRef)))))) {
			found.add(key);
		}
	}

	return found;
}

/** What `schema` answers for `filter`: its data, its issues, or what it threw (1.x overflows on a schema of itself). */
function outcome(schema: z.ZodType, filter: unknown): Outcome {
	try {
		const result = schema.safeParse(filter);

		return result.success ? { data: result.data, ok: true } : { messages: result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`), ok: false };
	} catch (error) {
		return { messages: [`threw: ${error instanceof Error ? error.message : String(error)}`], ok: false };
	}
}

/** How the model's clause parse refuses `filter`: its code, path and words. */
function refusal(filter: unknown): undefined | { code: ClauseErrorCode, message: string, path: string } {
	try {
		clauses.parseFilter(filter);
		return undefined;
	} catch (error) {
		return isClauseError(error) ? { code: error.code, message: error.message, path: error.path } : undefined;
	}
}

/** Refused by the clause parse with one of `codes` (or an `InvalidClause` matching `clauses`), its one issue the parse's own. */
const parseRefuses = (codes: readonly ClauseErrorCode[], clauseRefusals?: RegExp) => (filter: unknown, _old: Outcome, next: Outcome) => {
	const refused = refusal(filter);
	const isListed = !!refused && (codes.includes(refused.code) || (refused.code === 'InvalidClause' && !!clauseRefusals?.test(refused.message)));

	return !next.ok && isListed && isSameClause(next.messages, [`${refused.path}: ${refused.message}`]);
};

const differences: Readonly<Record<string, (filter: unknown, old: Outcome, next: Outcome) => boolean>> = {
	// 1.x overflowed its stack walking a schema of itself (z.json()); 2.0 reads it.
	'1.x overflowed on a schema of itself': (_, old) => !old.ok && old.messages.length === 1 && old.messages[0] === 'threw: Maximum call stack size exceeded',
	// 1.x walked a BSON value's own properties as a document's fields and named each below a forbidden path.
	'a BSON value read as one value': bsonPropertiesOnly,
	// A11: a DBRef is a reference, which no field's codec converts; 1.x converted it and reported where it couldn't.
	'a DBRef left unconverted (A11)': dbRefIssuesOnly,
	'a decided parse refusal (Q1–Q2)': parseRefuses(DECIDED),
	'a table check (mongod 8.0)': parseRefuses(TABLE_CHECKS, clauseRefusals),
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
			{ 'createdAt': { $gte: '2026-10-01T00:00:00.000Z' }, 'lines.at': '2026-10-01T00:00:00.000Z' },
			{ 'labels.2024': 'x', 'meta.a.b': 1, 'status.at': '2026-10-01T00:00:00.000Z' },
			{ ref: Object.fromEntries([['$ref', 'users'], ['$id', 'x']]) },
			{ owner: Object.fromEntries([['$ref', 'users'], ['$id', 'x'], ['name', 'n']]) }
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
