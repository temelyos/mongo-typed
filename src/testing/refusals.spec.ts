import * as fc from 'fast-check';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { InvalidClause } from './arbitraries.js';
import type { ParseRefusal } from './refusals.js';

import { canonical, ClauseError, isClauseError, mapValues, parseArrayFilters, parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, pathMatcher, serializeArrayFilters } from '../clauses/index.js';
import { arbInvalid } from './arbitraries.js';
import { differentialAsync } from './differential.js';
import { PARSE_REFUSAL_SEEDS, parseRefusals } from './refusals.js';
import { INVALID_SEEDS } from './seeds.js';

function parse({ arrayFilters, grammar, raw }: InvalidClause): unknown {
	switch (grammar) {
		case 'document': return parseDocument(raw);
		case 'expression': return parseExpression(raw);
		case 'filter': return parseFilter(raw);
		case 'projection': return parseProjection(raw);
		case 'update': return parseUpdate(raw, { arrayFilters });
	}
}

const SEEDS = Object.values(PARSE_REFUSAL_SEEDS).flat();

describe('parseRefusals()', () => {
	it('names seeds a parse refuses, each with its code', () => {
		for (const seed of SEEDS) assert.throws(() => parse(seed), { code: seed.code }, String(JSON.stringify(seed.raw)).slice(0, 60));
	});

	it('explains each seed\'s refusal against code that took it, every entry reached', async () => {
		const report = await differentialAsync(() => 'taken', parse, fc.constantFrom(...SEEDS), { allow: parseRefusals(), numRuns: 400, seed: 1 });

		for (const name of Object.keys(PARSE_REFUSAL_SEEDS)) assert.ok(report.allowed[name]! > 0, name);
	});

	it('takes the names a spec reaches, and tells a top-level __proto__ from another unsafe key by its path', () => {
		const allow = parseRefusals<unknown>(['top-level __proto__']);
		const refused = (raw: unknown) => ({ input: raw, new: { error: new ClauseError('UnsafeKey', raw === 'top' ? '__proto__' : 'a.constructor', 'x'), kind: 'threw' as const }, old: { kind: 'returned' as const, value: 1 } });

		assert.deepEqual(Object.keys(allow), ['top-level __proto__']);
		assert.equal(allow['top-level __proto__']!(refused('top')), true);
		assert.equal(allow['top-level __proto__']!(refused('nested')), false);
		assert.equal(parseRefusals<unknown>(['unsafe keys'])['unsafe keys']!(refused('nested')), true);
	});

	it('explains no InvalidClause, a refusal of the clause\'s form: a replacement-style update, a filter not an object', () => {
		const allow = parseRefusals<unknown>();
		const explains = (run: () => unknown) => {
			try {
				run();
			} catch (error) {
				return Object.values(allow).some(isAllowed => isAllowed({ input: undefined, new: { error, kind: 'threw' }, old: { kind: 'returned', value: 1 } }));
			}
			throw new Error('parsed');
		};

		assert.equal(explains(() => parseUpdate({ name: 'replaced' })), false);
		assert.equal(explains(() => parseFilter('name')), false);
		assert.equal(explains(() => parseFilter({ $and: [{ loc: { $near: [0, 0] } }, { loc: { $near: [0, 0] } }] })), true);
	});

	it('doesn\'t explain a refusal the old code made too, with the same code', () => {
		const error = new ClauseError('MixedOperators', 'a', 'x');
		const allow = parseRefusals<unknown>(['mixed operators']);

		assert.equal(allow['mixed operators']!({ input: 1, new: { error, kind: 'threw' }, old: { error, kind: 'threw' } }), false);
	});
});

describe('isClauseError()', () => {
	it('reads the brand, so an error from another copy of mongo-typed is one', () => {
		const brand = Symbol.for('mongo-typed.ClauseError');
		const fromAnotherCopy = Object.defineProperty(Object.assign(new Error('x'), { code: 'UnknownOperator', detail: 'x', path: '' }), brand, { value: true });

		assert.equal(isClauseError(new ClauseError('UnknownOperator', '', 'x')), true);
		assert.equal(isClauseError(fromAnotherCopy), true);
		assert.equal(isClauseError(Object.assign(new Error('x'), { code: 'UnknownOperator' })), false);
		assert.equal(isClauseError(null), false);
	});
});

describe('the positional count', () => {
	it('refuses two $ in an update path with PositionalCount, a path code', () => {
		assert.throws(() => parseUpdate({ $set: { 'a.$.b.$': 1 } }), { code: 'PositionalCount', path: 'a.$.b.$' });
		assert.throws(() => parseUpdate({ $set: { 'a.$[Bad]': 1 } }), { code: 'InvalidIdentifier' });
	});

	it('refuses a variable\'s name with InvalidVariable, not the path code InvalidIdentifier', () => {
		assert.throws(() => parseExpression({ $let: { in: 1, vars: { ROOT: 1 } } }), { code: 'InvalidVariable' });
		assert.throws(() => parseExpression({ $map: { as: 'Bad', in: '$$Bad', input: '$a' } }), { code: 'InvalidVariable' });
		assert.throws(() => parseExpression({ $let: { in: 1, vars: { 'a-b': 1 } } }), { code: 'InvalidVariable' });
		assert.throws(() => parseExpression('$$'), { code: 'InvalidVariable' });
		assert.throws(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ E: 1, e: 1 }] }), { code: 'InvalidIdentifier' });
	});
});

/** Every name is reached by its seeds: a name without one would fail every spec that spreads it. */
const NAMED: readonly ParseRefusal[] = Object.keys(PARSE_REFUSAL_SEEDS) as ParseRefusal[];

describe('PARSE_REFUSAL_SEEDS', () => {
	it('holds seeds for every refusal', () => {
		for (const name of NAMED) assert.ok(PARSE_REFUSAL_SEEDS[name].length > 0, name);
	});
});

describe('refusals inside a reference', () => {
	it('sit where the expression sits, with the reference in the words, never at a top-level __proto__', () => {
		const refusal = (raw: unknown) => {
			try {
				parseFilter(raw);
			} catch (error) {
				if (isClauseError(error)) return { code: error.code, detail: error.detail, path: error.path };
			}
			throw new Error('parsed');
		};
		const unsafe = refusal({ $expr: { $eq: ['$$ROOT.__proto__', 1] } });

		assert.deepEqual({ code: unsafe.code, path: unsafe.path }, { code: 'UnsafeKey', path: '$expr.$eq.0' });
		assert.match(unsafe.detail, /in the reference '\$\$ROOT\.__proto__'/);
		assert.deepEqual(refusal({ $expr: { $eq: ['$$ROOT.$x', 1] } }).path, '$expr.$eq.0');
		assert.deepEqual(refusal({ $expr: { $eq: ['$$ROOT..a', 1] } }).path, '$expr.$eq.0');
		assert.deepEqual(refusal({ $expr: { $eq: ['$__proto__', 1] } }).path, '$expr.$eq.0');

		const allow = parseRefusals<unknown>();
		const filed = (raw: unknown) => {
			try {
				parseFilter(raw);
			} catch (error) {
				return Object.entries(allow).find(([, isAllowed]) => isAllowed({ input: raw, new: { error, kind: 'threw' }, old: { kind: 'returned', value: 1 } }))?.[0];
			}
			return undefined;
		};

		assert.equal(filed({ $expr: { $eq: ['$$ROOT.__proto__', 1] } }), 'unsafe keys');
		assert.equal(filed(JSON.parse('{"__proto__": {"name": "x"}}')), 'top-level __proto__');
	});

	it('refuses an unsafe $map or $filter as, as an unsafe $let name', () => {
		for (const name of ['constructor', 'prototype', '__proto__']) {
			assert.throws(() => parseExpression({ $map: { as: name, in: 1, input: '$a' } }), { code: 'UnsafeKey', path: '$map.as' }, name);
			assert.throws(() => parseExpression({ $filter: { as: name, cond: true, input: '$a' } }), { code: 'UnsafeKey', path: '$filter.as' }, name);
		}
		assert.throws(() => parseExpression({ $let: { in: 1, vars: Object.fromEntries([['constructor', 1]]) } }), { code: 'UnsafeKey' });
	});
});

describe('refusal positions', () => {
	const at = (run: () => unknown) => {
		try {
			run();
		} catch (error) {
			if (isClauseError(error)) return `${error.code} ${error.path}`;
		}
		throw new Error('parsed');
	};

	it('put a path code at its position in the filter, arms and $elemMatch/$not included', () => {
		assert.equal(at(() => parseFilter({ items: { $elemMatch: { 'a.constructor': 1 } } })), 'UnsafeKey items.$elemMatch.a.constructor');
		assert.equal(at(() => parseFilter({ $or: [{ a: 1 }, { 'meta.constructor': 1 }] })), 'UnsafeKey $or.1.meta.constructor');
		assert.equal(at(() => parseFilter({ a: { $not: { $elemMatch: { 'x.$y': 1 } } } })), 'OperatorSegment a.$not.$elemMatch.x.$y');
		assert.equal(at(() => parseFilter({ $and: [{ items: { $elemMatch: { $or: [{ 'b.$': 1 }] } } }] })), 'PositionalInFilter $and.0.items.$elemMatch.$or.0.b.$');
		assert.equal(at(() => parseFilter({ items: { $elemMatch: JSON.parse('{"__proto__": 1}') } })), 'UnsafeKey items.$elemMatch.__proto__');
		assert.equal(at(() => parseFilter(JSON.parse('{"__proto__": 1}'))), 'UnsafeKey __proto__');
		assert.equal(at(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ 'e.constructor': 1 }] })), 'UnsafeKey arrayFilters.0.e.constructor');
	});

	it('put a pipeline\'s refusal at its stage, its operator and its field, so no two share a path', () => {
		const ref = '$x.__proto__';

		assert.equal(at(() => parseUpdate([{ $set: { a: { b: ref } } }])), 'UnsafeKey 0.$set.a.b');
		assert.equal(at(() => parseUpdate([{ $set: { z: 1 } }, { $set: { a: ref } }])), 'UnsafeKey 1.$set.a');
		assert.equal(at(() => parseUpdate([{ $addFields: { a: { $concat: [ref] } } }])), 'UnsafeKey 0.$addFields.a.$concat.0');
		assert.equal(at(() => parseUpdate([{ $replaceWith: { a: ref } }])), 'UnsafeKey 0.$replaceWith.a');
		assert.equal(at(() => parseUpdate([{ $replaceRoot: { newRoot: ref } }])), 'UnsafeKey 0.$replaceRoot.newRoot');
		assert.equal(at(() => parseUpdate([{ $project: { a: ref } }])), 'UnsafeKey 0.$project.a');
		assert.equal(at(() => parseUpdate([{ $set: 'x' }])), 'PipelineStage 0.$set');
		assert.equal(at(() => parseUpdate([{ $bogus: 1 }])), 'PipelineStage 0');
	});
});

describe('parseArrayFilters()', () => {
	it('refuses what needs no statement: a filter of the wrong grammar, a bad or repeated identifier', () => {
		for (const [filters, code] of [
			[[{ $where: 'true', e: 1 }], 'InvalidClause'],
			[[{ e: { $near: [1, 2] } }], 'InvalidClause'],
			[[{ $expr: { $eq: ['$e', 1] }, e: 1 }], 'InvalidClause'],
			[[{ $jsonSchema: {}, e: 1 }], 'InvalidClause'],
			[[{ E: 1 }], 'InvalidIdentifier'],
			[[{ 'e.a': 1, 'f.a': 1 }], 'InvalidIdentifier'],
			[[{ e: 1 }, { e: 2 }], 'DuplicateArrayFilter'],
			[['e'], 'InvalidClause'],
			[{ e: 1 }, 'InvalidClause']
		] as const) {
			assert.throws(() => parseArrayFilters(filters), { code }, JSON.stringify(filters));
		}
		assert.deepEqual(parseArrayFilters([{ 'e.qty': { $gt: 1 } }]).map(entry => ('identifier' in entry ? entry.identifier : entry.kind)), ['e']);
	});

	it('passes a null array filter over, as mongod does', () => {
		assert.deepEqual(parseArrayFilters([null]), [{ kind: 'skipped', value: null }]);
		assert.deepEqual(parseArrayFilters([{ e: 1 }, null]).map(entry => ('identifier' in entry ? entry.identifier : entry.kind)), ['e', 'skipped']);
		assert.deepEqual(parseUpdate({ $set: { a: 1 } }, { arrayFilters: [null, null] }).kind, 'update');
		assert.deepEqual(parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ e: 1 }, null] }).kind, 'update');
		// The identifier the statement uses still has no filter: mongod's words.
		assert.throws(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [null] }), { code: 'MissingArrayFilter', message: 'No array filter found for identifier \'e\' in path \'a.$[e]\'' });
		assert.throws(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ $jsonSchema: {}, e: 1 }] }), { message: 'Error parsing array filter :: caused by :: $jsonSchema is not allowed in this context' });
	});

	it('leaves the checks that need the statement to parseUpdate', () => {
		assert.doesNotThrow(() => parseArrayFilters([{ e: 1 }]));
		assert.throws(() => parseUpdate({ $set: { a: 1 } }, { arrayFilters: [{ e: 1 }] }), { code: 'UnusedArrayFilter' });
		assert.throws(() => parseUpdate({ $set: { 'a.$[f]': 1 } }, { arrayFilters: [{ e: 1 }] }), { code: 'MissingArrayFilter' });
		assert.throws(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [{ $where: 'true', e: 1 }] }), { code: 'InvalidClause' });
	});
});

describe('skipped array filters', () => {
	it('read undefined as null, as the driver sends it', () => {
		assert.deepEqual(parseArrayFilters([undefined]), [{ kind: 'skipped', value: undefined }]);
		assert.doesNotThrow(() => parseUpdate({ $set: { 'a.$[e]': 1 } }, { arrayFilters: [undefined, { e: 1 }] }));
	});

	it('let a pipeline take a list of only null or undefined filters, as mongod does', () => {
		assert.doesNotThrow(() => parseUpdate([{ $set: { a: 1 } }], { arrayFilters: [null] }));
		assert.doesNotThrow(() => parseUpdate([{ $set: { a: 1 } }], { arrayFilters: [undefined, null] }));
		assert.throws(() => parseUpdate([{ $set: { a: 1 } }], { arrayFilters: [null, { e: 1 }] }), { message: 'arrayFilters may not be specified for pipeline-style updates' });
	});

	it('write the list back exactly, after mapValues and canonical too', () => {
		for (const [update, arrayFilters] of [
			[{ $set: { 'a.$[e]': 1 } }, [null, { e: 1 }]],
			[{ $set: { 'a.$[e].x': 1, 'b.$[f]': 2 } }, [{ e: 1 }, null, { f: 2 }]],
			[{ $set: { 'a.$[e]': 1 } }, [undefined, { e: 1 }]]
		] as const) {
			const tree = parseUpdate(update, { arrayFilters });
			const lists = (each: typeof tree) => (each.form === 'operators' ? serializeArrayFilters(each.arrayFilters) : []);

			assert.deepEqual(lists(tree), arrayFilters);
			assert.deepEqual(lists(canonical(tree)), arrayFilters);
			assert.deepEqual(lists(mapValues(tree, () => true, ({ value }) => value)), arrayFilters);
		}

		const mapped = mapValues(parseUpdate({ $set: { 'lines.$[e].qty': 1 } }, { arrayFilters: [null, { 'e.sku': 'a' }] }), pathMatcher(['lines.sku']), () => 'b');

		assert.deepEqual(mapped.form === 'operators' && serializeArrayFilters(mapped.arrayFilters), [null, { 'e.sku': 'b' }]);
	});
});

describe('refusal details', () => {
	const secret = 'planted-secret';
	/**
	 * Wordings where mongod prints the value itself (its probes): an unknown type alias, a bare value beside an
	 * exclusion, an operator before `$near`, a geo specifier it doesn't know, a `$near` geometry not a Point.
	 */
	const printedByMongod = [/^Unknown type name alias: /, /Cannot use an expression [^:]+: .* in an exclusion projection/, /^near must be first in: /, /^unknown geo specifier: /, /^invalid point in geo near query \$geometry argument: /];
	const plant = (value: unknown): unknown => {
		if (typeof value === 'string') return value.startsWith('$') ? value : secret;
		if (Array.isArray(value)) return value.map(plant);
		if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plant(item)]));

		return value;
	};
	const detail = (seed: InvalidClause) => {
		try {
			parse({ ...seed, ...(seed.arrayFilters && { arrayFilters: plant(seed.arrayFilters) as readonly unknown[] }), raw: plant(seed.raw) });
		} catch (error) {
			if (isClauseError(error)) return error.detail;
		}
		return '';
	};

	it('print no value a clause holds beyond what mongod\'s own words print', async () => {
		const seeds: InvalidClause[] = [
			...INVALID_SEEDS,
			...Object.values(PARSE_REFUSAL_SEEDS).flat(),
			...await fc.sample(arbInvalid(), { numRuns: 500, seed: 3 }),
			{ code: 'MixedOperators', grammar: 'filter', raw: { email: { $eq: 'ada@example.com', note: 'salary 90000' } } },
			{ code: 'InvalidOperand', grammar: 'filter', raw: { name: { $elemMatch: 'ada@example.com' } } },
			{ code: 'MixedOperators', grammar: 'update', raw: { $set: { a: 1 }, note: 'salary' } },
			{ code: 'InvalidClause', grammar: 'filter', raw: 'ada@example.com' },
			{ code: 'InvalidClause', grammar: 'document', raw: 'ada@example.com' },
			// Operator expressions.
			{ code: 'InvalidClause', grammar: 'projection', raw: { a: 0, b: { $literal: 'ada@example.com' } } },
			{ code: 'InvalidClause', grammar: 'projection', raw: { a: 0, b: { $concat: ['ada', '@example.com'] } } },
			{ code: 'PipelineField', grammar: 'update', raw: [{ $project: { a: 0, b: { $literal: 'ada@example.com' } } }] },
			{ code: 'InvalidOperand', grammar: 'expression', raw: { $abs: ['ada@example.com', 'salary'] } },
			{ code: 'InvalidOperand', grammar: 'expression', raw: { $dateFromParts: { other: 'ada@example.com', year: 2026 } } },
			{ code: 'UnknownOperator', grammar: 'filter', raw: { $expr: { $concat: ['ada', { $bogus: 'salary' }] } } },
			// Geo operands.
			{ code: 'InvalidOperand', grammar: 'filter', raw: { loc: { $geoIntersects: { $box: [[0, 0], ['ada@example.com', 1]] } } } },
			{ code: 'InvalidOperand', grammar: 'filter', raw: { pt: { $geoWithin: { $box: [[0, 0], [1, 1]], $center: [['ada@example.com', 0], 1] } } } },
			{ code: 'UnknownOperator', grammar: 'filter', raw: { pt: { $maxDistance: 5, $near: [1, 2] } } },
			{ code: 'InvalidOperand', grammar: 'filter', raw: { loc: { $near: { $geometry: { coordinates: 'ada@example.com', type: 'LineString' } } } } }
		];

		for (const seed of seeds) {
			const words = detail(seed);

			if (!printedByMongod.some(wording => wording.test(words))) assert.ok(!words.includes(secret), words);
		}
	});

	it('name the offending key, not its value', () => {
		assert.equal(detail({ code: 'MixedOperators', grammar: 'filter', raw: { email: { $eq: 'x', note: 'y' } } }), 'The condition at \'email\' mixes operators and fields: \'note\' beside \'$eq\'');
		assert.equal(detail({ code: 'InvalidOperand', grammar: 'filter', raw: { name: { $elemMatch: 'x' } } }), '$elemMatch needs an Object, got string');
	});
});
