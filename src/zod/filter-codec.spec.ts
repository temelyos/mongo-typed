/* eslint-disable @typescript-eslint/no-unused-vars */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';

import type { ObjFilter } from '../filter.js';
import type { Assert, Equals } from '../types.js';

import { parseFilter } from '../clauses/index.js';
import { filterCodec } from './filter-codec.js';

const isoDate = z.codec(z.iso.datetime(), z.date(), {
	decode: value => new Date(value),
	encode: date => date.toISOString()
});

const shift = z.object({ owner: z.string(), startAt: isoDate });

const roster = z.object({
	closedAt: isoDate.nullable().optional(),
	createdAt: isoDate,
	holidays: z.array(isoDate),
	name: z.string().min(1),
	owner: z.object({ _id: z.string(), name: z.string() }),
	reviewedAt: z.date().optional(),
	shifts: z.array(shift),
	sub: z.object({ at: isoDate, checkedAt: z.date().optional(), label: z.string() }).optional()
});

const request = z.object({ where: filterCodec(roster).optional() });

const oct1 = new Date('2026-10-01T00:00:00.000Z');
const oct8 = new Date('2026-10-08T00:00:00.000Z');

/** What a filter looks like after a JSON round trip: every Date is an ISO string. */
function overJson<T>(value: T): unknown {
	return JSON.parse(JSON.stringify(value));
}

describe('filterCodec()', () => {
	it('decodes a codec field\'s operands inside a z.object parse', () => {
		const { where } = request.parse({ where: overJson({ $or: [{ createdAt: { $gte: oct1, $lt: oct8 } }, { createdAt: oct1 }] }) });

		assert.deepEqual(where, { $or: [{ createdAt: { $gte: oct1, $lt: oct8 } }, { createdAt: oct1 }] });
	});

	it('decodes by the element\'s full path under $elemMatch', () => {
		const { where } = request.parse({ where: overJson({ shifts: { $elemMatch: { owner: 'u', startAt: { $in: [oct1] } } } }) });

		assert.deepEqual(where, { shifts: { $elemMatch: { owner: 'u', startAt: { $in: [oct1] } } } });
	});

	it('decodes an array field\'s elements, whether compared one at a time or whole', () => {
		const { where } = request.parse({ where: overJson({ $and: [{ holidays: oct1 }, { holidays: { $all: [oct1, oct8] } }, { holidays: [oct1] }] }) });

		assert.deepEqual(where, { $and: [{ holidays: oct1 }, { holidays: { $all: [oct1, oct8] } }, { holidays: [oct1] }] });
	});

	it('reads an ISO string as a date for a z.date() field', () => {
		const { where } = request.parse({ where: overJson({ reviewedAt: { $lt: oct8 } }) });

		assert.deepEqual(where, { reviewedAt: { $lt: oct8 } });
	});

	it('keeps a value that is already decoded', () => {
		const { where } = request.parse({ where: { createdAt: { $gte: oct1 }, reviewedAt: oct8 } });

		assert.deepEqual(where, { createdAt: { $gte: oct1 }, reviewedAt: oct8 });
	});

	it('encodes dates to ISO strings, the way back', () => {
		const where: ObjFilter<z.output<typeof roster>> = {
			$or: [{ createdAt: { $gte: oct1 } }, { reviewedAt: oct8 }],
			holidays: [oct1],
			name: 'Pat',
			shifts: { $elemMatch: { startAt: { $in: [oct1] } } }
		};

		assert.deepEqual(z.encode(request, { where }), { where: overJson(where) });
	});

	it('round-trips a filter through encode and decode', () => {
		const where: ObjFilter<z.output<typeof roster>> = { createdAt: { $gte: oct1, $lt: oct8 }, holidays: { $all: [oct1] }, reviewedAt: { $ne: oct8 } };

		assert.deepEqual(z.decode(request, z.encode(request, { where })), { where });
	});

	it('keeps a value that is already encoded', () => {
		assert.deepEqual(z.encode(request, { where: { createdAt: { $gte: oct1.toISOString() } } as never }), { where: { createdAt: { $gte: oct1.toISOString() } } });
	});

	it('rejects a value its field cannot decode, naming the field', () => {
		const result = request.safeParse({ where: { createdAt: { $gte: 'not a date' } } });

		assert.equal(result.success, false);
		assert.deepEqual(result.error.issues.map(issue => issue.path), [['where', 'createdAt']]);
	});

	it('leaves other fields, nulls, unknown paths and non-value operators as they are', () => {
		const filter = {
			closedAt: null,
			createdAt: { $exists: true },
			extra: '2026-10-01T00:00:00.000Z',
			name: { $ne: '' },
			owner: Object.fromEntries([['name', 'Pat'], ['_id', 'o']])
		};
		const { where } = request.parse({ where: filter });

		assert.deepEqual(where, filter);
		assert.deepEqual(Object.keys(where!.owner as object), ['name', '_id']);
	});

	it('round-trips the dates inside an embedded document compared whole', () => {
		const sub = { at: oct1, checkedAt: oct8, label: 'a' };

		for (const where of [{ sub }, { sub: { $eq: sub } }, { sub: { $in: [sub] } }, { sub: { $ne: sub } }, { sub: { $nin: [sub] } }] as ObjFilter<z.output<typeof roster>>[]) {
			assert.deepEqual(request.parse(overJson(z.encode(request, { where }))), { where }, JSON.stringify(where));
		}
	});

	it('round-trips the dates inside an array of documents compared whole', () => {
		const shifts = [{ owner: 'u', startAt: oct1 }];

		for (const where of [{ shifts }, { shifts: { $in: [shifts] } }, { shifts: { $all: shifts } }, { shifts: shifts[0] }] as ObjFilter<z.output<typeof roster>>[]) {
			assert.deepEqual(request.parse(overJson(z.encode(request, { where }))), { where }, JSON.stringify(where));
		}
	});

	it('keeps an embedded document\'s keys and their order, unknown ones too', () => {
		const sub = Object.fromEntries([['label', 'a'], ['extra', 'x'], ['at', oct1]]);
		const encoded = z.encode(request, { where: { sub } as never });
		const { where } = request.parse(overJson(encoded));

		assert.deepEqual(Object.keys((encoded.where as { sub: object }).sub), ['label', 'extra', 'at']);
		assert.deepEqual(where, { sub });
		assert.deepEqual(Object.keys(where!.sub as object), ['label', 'extra', 'at']);
	});

	it('leaves a string inside an embedded document that only looks like a date', () => {
		const iso = '2026-10-01T00:00:00.000Z';
		const { where } = request.parse({ where: { sub: { at: iso, extra: iso, label: iso } } });

		assert.deepEqual(where, { sub: { at: oct1, extra: iso, label: iso } });
	});

	it('rejects a date inside an embedded document that its field cannot decode, naming the field', () => {
		const result = request.safeParse({ where: { sub: { at: 'not a date', label: 'a' } } });

		assert.deepEqual(result.error?.issues.map(issue => issue.path), [['where', 'sub', 'at']]);
	});

	it('refuses a where that is not an object', () => {
		assert.equal(request.safeParse({ where: 'createdAt' }).success, false);
		assert.equal(request.safeParse({ where: [] }).success, false);
	});

	it('refuses a where that is an object but not a plain one, which would read as the empty filter', () => {
		for (const where of [new Map([['name', 'x']]), new Date(), new (class Where { name = 'x'; })()]) {
			assert.equal(request.safeParse({ where }).success, false, where.constructor.name);
			assert.equal(filterCodec(roster, { untrusted: true }).safeParse(where).success, false, where.constructor.name);
		}
		assert.equal(request.safeParse({ where: Object.assign(Object.create(null) as object, { name: 'x' }) }).success, true);
	});

	it('passes through a key named like an Object.prototype member instead of throwing', () => {
		for (const where of [
			{ toString: 1, valueOf: { $gt: 1 } },
			{ 'sub.hasOwnProperty': 'x' },
			{ shifts: { $elemMatch: { isPrototypeOf: 'x' } } }
		]) {
			assert.deepEqual(request.parse({ where }), { where }, JSON.stringify(where));
		}
	});

	it('refuses what the parse refuses, naming the key', () => {
		for (const [where, path] of [
			[{ constructor: 'x' }, ['where', 'constructor']],
			[{ 'owner.$where': 'x' }, ['where', 'owner', '$where']],
			[{ sub: { $in: [{ $gt: 'a' }] } }, ['where', 'sub', '$in', '0']],
			[{ name: { $eq: 'a', label: 'b' } }, ['where', 'name']],
			[{ name: { $like: 'a' } }, ['where', 'name', '$like']]
		] as const) {
			const result = request.safeParse({ where });

			assert.equal(result.success, false, JSON.stringify(where));
			assert.deepEqual(result.error.issues.map(issue => issue.path), [path], JSON.stringify(where));
		}
	});

	it('refuses, untrusted too, an element mongod reads as operators: $in led by a $ key, $all led by an operator', () => {
		const untrusted = filterCodec(roster, { untrusted: true });

		for (const [where, clauseCode] of [[{ name: { $all: [{ $gt: 'a' }] } }, 'InvalidOperand'], [{ name: { $all: ['a', { $regex: 'a' }] } }, 'InvalidOperand'], [{ name: { $in: [{ $eq: 'a' }] } }, 'InvalidOperand'], [{ name: { $all: [{ $elemMatch: { $gt: 'a' }, x: 1 }] } }, 'MixedOperators']] as const) {
			const result = untrusted.safeParse(where);

			assert.equal(result.success, false, JSON.stringify(where));
			assert.equal((result.error.issues[0] as undefined | { params?: { clauseCode?: string } })?.params?.clauseCode, clauseCode, JSON.stringify(where));
		}
		assert.ok(untrusted.safeParse({ name: { $all: [{ $not: 'a', $x: 1 }] } }).success);
	});

	it('takes any key inside a value compared whole as data, its own key, converting the fields it names', () => {
		const iso = oct1.toISOString();
		const { where } = request.parse({ where: JSON.parse(`{"sub": {"$eq": {"constructor": "x", "label": "a", "at": "${iso}", "$budget": 1}}, "owner": {"$eq": {"__proto__": {"name": "x"}}}}`) }) as { where: { owner: { $eq: object }, sub: { $eq: object } } };

		assert.deepEqual(where.sub.$eq, { $budget: 1, at: oct1, constructor: 'x', label: 'a' });
		assert.ok(Object.hasOwn(where.owner.$eq, '__proto__'));
		assert.equal(Object.getPrototypeOf(where.owner.$eq), Object.prototype);
		assert.equal(({} as { name?: unknown }).name, undefined);
	});

	it('decodes a date field reached through an intersection, record, tuple or transformed object', () => {
		const iso = oct1.toISOString();
		const cases: [z.ZodType<object>, Record<string, unknown>, Record<string, unknown>][] = [
			[z.intersection(z.object({ a: z.string() }), z.object({ at: z.date() })), { at: iso }, { at: oct1 }],
			[z.object({ meta: z.record(z.string(), z.date()) }), { 'meta.x': iso }, { 'meta.x': oct1 }],
			[z.object({ range: z.tuple([z.string(), z.date()]) }), { 'range.1': iso }, { 'range.1': oct1 }],
			[z.object({ sub: z.object({ at: z.date() }).transform(sub => sub) }), { 'sub.at': iso }, { 'sub.at': oct1 }]
		];

		for (const [model, where, expected] of cases) {
			assert.deepEqual(filterCodec(model).parse(where), expected, JSON.stringify(where));
		}
	});

	it('decodes a key that union options type differently by whichever option accepts the value', () => {
		const event = z.object({
			ev: z.discriminatedUnion('k', [
				z.object({ k: z.literal('a'), v: z.string() }),
				z.object({ k: z.literal('b'), v: z.date() })
			])
		});
		const iso = oct1.toISOString();

		assert.deepEqual(filterCodec(event).parse({ 'ev.v': iso }), { 'ev.v': iso }, 'a string option keeps the string');
		assert.deepEqual(filterCodec(z.object({ ev: z.union([z.object({ v: z.number() }), z.object({ v: z.date() })]) })).parse({ 'ev.v': iso }), { 'ev.v': oct1 });
	});

	it('types the parsed filter by the model\'s output and the accepted one by its input', () => {
		type Output = Assert<Equals<z.output<ReturnType<typeof filterCodec<typeof roster>>>, ObjFilter<z.output<typeof roster>>>>;
		type Input = Assert<Equals<z.input<ReturnType<typeof filterCodec<typeof roster>>>, ObjFilter<z.input<typeof roster>>>>;
	});

	it('still converts a path first seen after a model has seen many distinct ones', () => {
		const model = z.object({ at: isoDate, holidays: z.array(isoDate) });
		const schema = filterCodec(model);
		for (let i = 0; i < 1500; i++) schema.parse({ [`holidays.${i}`]: '2026-10-01T00:00:00.000Z', [`unknown${i}`]: 1 });

		assert.deepEqual(schema.parse({ 'at': '2026-10-08T00:00:00.000Z', 'holidays.2000': '2026-10-01T00:00:00.000Z' }), { 'at': oct8, 'holidays.2000': oct1 });
		assert.deepEqual(schema.parse({ 'holidays.5': '2026-10-01T00:00:00.000Z' }), { 'holidays.5': oct1 });
	});

	it('resolves tuple positions and numeric object keys by their own schema, whichever was seen first', () => {
		const iso = '2026-10-01T00:00:00.000Z';
		const schema = filterCodec(z.object({
			codes: z.object({ 0: z.string(), 1: isoDate }),
			range: z.tuple([z.string(), isoDate], isoDate)
		}));
		for (const _ of [1, 2]) {
			assert.deepEqual(schema.parse({ 'codes.0': iso, 'range.0': iso }), { 'codes.0': iso, 'range.0': iso });
			assert.deepEqual(schema.parse({ 'codes.1': iso, 'range.1': iso, 'range.7': iso }), { 'codes.1': oct1, 'range.1': oct1, 'range.7': oct1 });
		}
	});

	it('decodes a value on a field that holds arrays of itself', () => {
		type Nested = Date | Nested[];
		const nested: z.ZodType<Nested> = z.lazy(() => z.union([z.array(nested), z.date()]));
		const deep: z.ZodType<unknown[]> = z.lazy(() => z.array(deep));
		const schema = filterCodec(z.object({ deep, nested }));
		assert.deepEqual(schema.parse({ deep: 'x', nested: 'y' }), { deep: 'x', nested: 'y' });
	});

	it('has a JSON Schema, as one where it is part of a request', () => {
		assert.equal(z.toJSONSchema(filterCodec(roster), { io: 'input' }).type, 'object');
		assert.equal(z.toJSONSchema(request, { io: 'input', unrepresentable: 'any' }).type, 'object');
	});
});

const account = z.object({
	authorizations: z.array(z.object({ hash: z.string(), service: z.string() })),
	config: z.object({ password: z.string(), theme: z.string() }),
	name: z.string()
});

const guarded = filterCodec(account, { forbiddenPaths: ['authorizations.hash', 'config.password'], untrusted: true });

function refused(schema: z.ZodType, filter: unknown): string[] {
	const result = schema.safeParse(filter);
	assert.equal(result.success, false);
	return result.error!.issues.map(issue => issue.message);
}

describe('filterCodec() and a date its field declares in a union, a pipe or a tuple', () => {
	const event = z.object({ at: z.date(), count: z.number() });
	/** `condition` on `path`, by default a field `field`, decoded as it comes over JSON. */
	const decoded = (field: z.ZodType, condition: unknown, path = 'field') => (
		z.decode(filterCodec(z.object({ field }), { untrusted: true }) as z.ZodType, overJson({ [path]: condition })) as Record<string, unknown>
	)[path];

	/** A codec of text that hands it on as it is, declared to make a `made`. */
	const making = (made: z.ZodType) => z.codec(z.string(), made, { decode: value => value as never, encode: value => value as never });

	const dates: Record<string, z.ZodType> = {
		'a codec making a date or null, or a number': z.union([z.codec(z.string(), z.union([z.date(), z.null()]), { decode: value => (Number.isNaN(Date.parse(value)) ? null : new Date(value)), encode: date => date?.toISOString() ?? '' }), z.number()]),
		'a codec or a boolean': z.union([isoDate, z.boolean()]),
		'a date behind a lazy': z.lazy(() => z.union([z.date(), z.null()])),
		'a date or a literal': z.union([z.date(), z.literal('never')]),
		'a date or a number, in a union again': z.union([z.union([z.date(), z.number()]), z.null()]).optional(),
		'a date or null': z.union([z.null(), z.date()]),
		'a list of dates or null': z.union([z.array(z.date()), z.null()]),
		'a pipe making a date of text': z.string().transform(text => new Date(text)).pipe(z.date()),
		'a preprocess making a date': z.preprocess(value => value, z.date().optional()).nullable(),
		'a preprocess making a list of dates': z.preprocess(value => value, z.array(z.date()))
	};

	for (const [name, field] of Object.entries(dates)) {
		it(`reads an ISO string as a date for ${name}, by every operator`, () => {
			assert.deepEqual(decoded(field, oct1), oct1);
			for (const op of ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte']) assert.deepEqual(decoded(field, { [op]: oct1 }), { [op]: oct1 }, op);
			for (const op of ['$in', '$nin']) assert.deepEqual(decoded(field, { [op]: [oct1, null] }), { [op]: [oct1, null] }, op);
			assert.deepEqual(decoded(field, { $not: { $gte: oct1 } }), { $not: { $gte: oct1 } });
			assert.deepEqual(decoded(field, { $elemMatch: { $gte: oct1 } }), { $elemMatch: { $gte: oct1 } });
			// What is no date stays as it is, and isn't refused.
			assert.equal(decoded(field, 'never'), 'never');
		});
	}

	const texts: Record<string, z.ZodType> = {
		'a date in a tuple with text': z.tuple([z.date(), z.string()]),
		'a date or a list of text': z.union([z.date(), z.array(z.string())]),
		'a date or anything': z.union([isoDate, z.unknown()]),
		'a date or text': z.union([z.date(), z.string()]),
		'a date or text a codec makes': z.union([z.date(), making(making(z.union([z.string(), z.number()])))]),
		'a date or text of a format': z.union([z.date(), z.email()]),
		'a date or the list of text a codec makes': z.union([z.date(), making(z.array(z.string()))]),
		'a date or this very text': z.union([z.date(), z.literal(oct1.toISOString())]),
		'a date turned into text': z.date().transform(date => date.toISOString()),
		'text a transform makes a date': z.string().transform(text => new Date(text))
	};

	for (const [name, field] of Object.entries(texts)) {
		it(`leaves an ISO string as text for ${name}, which may hold it so`, () => {
			for (const condition of [oct1, { $gte: oct1 }, { $in: [oct1] }]) assert.deepEqual(decoded(field, condition), overJson(condition));
		});
	}

	const unsaying: Record<string, z.ZodType> = {
		'a codec': making(z.object({ at: z.string() })),
		'a custom schema': z.custom<object>(),
		'any value': z.unknown(),
		'a transform': z.string().transform(text => JSON.parse(text) as object)
	};

	for (const [name, other] of Object.entries(unsaying)) {
		it(`leaves an ISO string as text inside an object that may be ${name}`, () => {
			const field = z.union([z.object({ at: z.union([z.date(), z.null()]) }), other]);

			assert.equal(decoded(field, oct1, 'field.at'), oct1.toISOString());
			assert.deepEqual(decoded(field, { at: oct1 }), { at: oct1.toISOString() });
		});
	}

	it('refuses no filter where a function of the model throws or is asynchronous', () => {
		const throws = () => {
			throw new RangeError('no day');
		};
		const fields = [
			z.union([z.codec(z.string(), z.date(), { decode: throws, encode: date => date.toISOString() }), z.null()]),
			z.union([z.date(), z.custom<object>(throws)]),
			z.union([z.date(), z.custom<object>(async () => true)])
		];

		for (const field of fields) {
			for (const text of ['never', oct1.toISOString()]) assert.equal(decoded(field, text), text);
		}
	});

	it('reads a list compared with a tuple of lists as any of those', () => {
		assert.deepEqual(decoded(z.tuple([z.array(z.union([z.date(), z.null()]))]), [oct1, oct8]), [oct1, oct8]);
		assert.deepEqual(decoded(z.tuple([z.array(z.date()), z.array(z.string())]), [oct1]), [oct1.toISOString()]);
	});

	it('reads a value nested deep in a schema that builds itself anew each time in milliseconds', () => {
		const pair = (): z.ZodType => z.lazy(() => z.object({ at: z.union([z.date(), z.null()]), kids: z.tuple([pair(), pair()]).optional() }));
		const either = (): z.ZodType => z.lazy(() => z.preprocess(value => value, z.union([z.date(), z.object({ kids: either() }), z.object({ kids: either() })])));
		let value: object = { at: oct1 };

		for (let level = 0; level < 100; level++) value = { kids: value };
		for (const field of [pair(), either()]) {
			const started = performance.now();

			for (const [condition, path] of [[value, 'field'], [oct1, `field${'.kids'.repeat(100)}`]] as const) assert.deepEqual(decoded(field, condition, path), overJson(condition));
			assert.ok(performance.now() - started < 2000, `took ${performance.now() - started}ms`);
		}
	});

	it('reads the dates of an object a preprocess makes, by a path and compared whole', () => {
		const made = z.preprocess(value => value, event);
		const list = z.preprocess(value => value, z.array(event));

		assert.deepEqual(decoded(made, { $lte: oct1 }, 'field.at'), { $lte: oct1 });
		assert.deepEqual(decoded(made, { at: oct1, count: 1 }), { at: oct1, count: 1 });
		assert.deepEqual(decoded(list, { $lte: oct1 }, 'field.at'), { $lte: oct1 });
		assert.deepEqual(decoded(list, { $elemMatch: { at: { $gte: oct1 } } }), { $elemMatch: { at: { $gte: oct1 } } });
		assert.deepEqual(decoded(list, [{ at: oct1, count: 1 }]), [{ at: oct1, count: 1 }]);
		assert.equal(decoded(made, 'soon', 'field.at'), 'soon');
	});

	it('reads the dates of a tuple compared whole, each place by its own schema', () => {
		const pair = z.tuple([z.date(), z.string()]);
		const [date, text] = [oct1, oct8.toISOString()];

		assert.deepEqual(decoded(pair, [date, text]), [date, text]);
		assert.deepEqual(decoded(pair, { $in: [[date, text]] }), { $in: [[date, text]] });
		assert.deepEqual(decoded(pair, { $ne: [date, text] }), { $ne: [date, text] });
		assert.deepEqual(decoded(z.array(pair), [[date, text]]), [[date, text]]);
		assert.deepEqual(decoded(z.array(pair), [date, text]), [date, text]);
		assert.deepEqual(decoded(z.tuple([z.string()], z.date()), [text, oct1, oct8]), [text, oct1, oct8]);
		assert.deepEqual(decoded(z.tuple([event, z.string()]), oct1, 'field.at'), oct1);
	});
});

describe('filterCodec() with untrusted', () => {
	it('refuses an operator that runs code or a pipeline, at any depth', () => {
		for (const filter of [
			{ $where: 'this.name' },
			{ $or: [{ $expr: { $eq: ['$name', 'a'] } }] },
			{ authorizations: { $elemMatch: { $function: {} } } },
			{ name: { $not: { $jsonSchema: {} } } }
		]) {
			assert.deepEqual(refused(guarded, filter), ['Filter contains a forbidden operator or value.']);
		}
	});

	it('refuses anything but plain data', () => {
		class Probe {}
		const sparse: unknown[] = [];
		sparse[2] = 'a';

		refused(guarded, { name: () => 'a' });
		refused(guarded, { name: new Probe() });
		refused(guarded, { name: new Map() });
		refused(guarded, { name: { $in: sparse } });
	});

	it('refuses an object reached twice, and a cycle', () => {
		const clause = { name: 'a' };
		const cycle: Record<string, unknown> = { name: 'a' };
		cycle['$and'] = [cycle];

		refused(guarded, { $or: [clause, clause] });
		refused(guarded, cycle);
	});

	it('accepts the same Date twice and equal objects built separately', () => {
		const at = new Date('2026-10-01T00:00:00.000Z');
		const schema = filterCodec(roster, { untrusted: true });

		assert.equal(schema.safeParse({ $or: [{ createdAt: at }, { reviewedAt: at }] }).success, true);
		assert.equal(schema.safeParse({ $or: [{ name: 'a' }, { name: 'a' }] }).success, true);
	});

	it('leaves those operators to a trusted caller', () => {
		assert.equal(filterCodec(account).safeParse({ $expr: { $eq: ['$name', 'a'] } }).success, true);
	});
});

describe('filterCodec() with forbiddenPaths', () => {
	it('refuses a forbidden path however the filter names it', () => {
		for (const filter of [
			{ 'authorizations.hash': 'x' },
			{ 'authorizations.hash': { $options: 'i', $regex: '^ab' } },
			{ 'authorizations.0.hash': { $exists: true } },
			{ authorizations: { $elemMatch: { hash: 'x' } } },
			{ authorizations: { $all: [{ $elemMatch: { hash: { $regex: '^ab' } } }] } },
			{ authorizations: { $not: { $elemMatch: { hash: 'x' } } } },
			{ $or: [{ authorizations: { $elemMatch: { $and: [{ hash: 'x' }] } } }] },
			{ $or: [{ 'config.password': { $ne: null } }] }
		]) {
			assert.deepEqual(refused(guarded, filter), ['Filter references a forbidden field.'], JSON.stringify(filter));
		}
	});

	it('refuses a forbidden field inside a parent compared whole', () => {
		refused(guarded, { config: { password: 'x', theme: 't' } });
		refused(guarded, { config: { $in: [{ password: 'x', theme: 't' }] } });
		refused(guarded, { config: { $ne: { password: 'x', theme: 't' } } });
		refused(guarded, { authorizations: [{ hash: 'x', service: 's' }] });
	});

	it('refuses what lies below a forbidden object', () => {
		refused(filterCodec(account, { forbiddenPaths: ['config'] }), { 'config.theme': 'dark' });
	});

	it('names the forbidden path in the issue', () => {
		const result = z.object({ where: guarded }).safeParse({ where: { 'authorizations.hash': 'x' } });

		assert.deepEqual(result.error?.issues.map(issue => issue.path), [['where', 'authorizations', 'hash']]);
	});

	it('allows the fields beside a forbidden one, and its parent without a value', () => {
		assert.equal(guarded.safeParse({ 'authorizations.service': 'google', 'config.theme': 'dark' }).success, true);
		assert.equal(guarded.safeParse({ authorizations: { $exists: true, $size: 1 } }).success, true);
	});

	it('refuses operators that name fields where they cannot be checked, even from a trusted caller', () => {
		const schema = filterCodec(account, { forbiddenPaths: ['config.password'] });

		for (const filter of [
			{ $expr: { $eq: [{ $getField: { field: { $concat: ['pass', 'word'] }, input: '$config' } }, 'x'] } },
			{ $or: [{ $where: 'this.config.password === "x"' }] },
			{ $jsonSchema: { properties: { config: { properties: { password: { enum: ['x'] } } } } } }
		]) {
			assert.deepEqual(refused(schema, filter), ['Filter references fields through an operator forbiddenPaths cannot check.'], JSON.stringify(filter));
		}
	});

	it('refuses every $expr, as one reading an ancestor or the whole row reads the forbidden field too', () => {
		const schema = filterCodec(account, { forbiddenPaths: ['config.password'] });
		const message = 'Filter references fields through an operator forbiddenPaths cannot check.';

		for (const filter of [
			{ $expr: { $eq: ['$config.theme', 'x'] } },
			{ $expr: { $eq: ['$config', { password: 'x' }] } },
			{ $expr: { $eq: ['$$ROOT', {}] } },
			{ $or: [{ name: 'a' }, { $expr: { $eq: [1, 1] } }] }
		]) {
			assert.deepEqual(refused(schema, filter), [message], JSON.stringify(filter));
		}
	});

	it('takes $text, as 1.x did', () => {
		assert.equal(filterCodec(account, { forbiddenPaths: ['config.password'] }).safeParse({ $text: { $search: 'x' } }).success, true);
	});

	it('refuses a __proto__ key at the top of the filter, which a record parse would drop', () => {
		const result = filterCodec(account).safeParse(JSON.parse('{"__proto__": {"name": "x"}}'));

		assert.equal(result.success, false);
	});

	it('refuses a forbidden record key spelled in digits, and no other key of the record', () => {
		const schema = filterCodec(z.object({ prices: z.record(z.string(), z.number()) }), { forbiddenPaths: ['prices.2024' as never] });

		assert.equal(schema.safeParse({ 'prices.2024': 1 }).success, false);
		assert.equal(schema.safeParse({ 'prices.1999': 1 }).success, true);
	});

	it('reads a filter on a recursive schema without overflowing, and makes any failure an issue', () => {
		const schema = filterCodec(z.object({ data: z.json() }));

		assert.equal(schema.safeParse({ 'data.a.b.c.d': 1, 'data.x': { $gt: 1 } }).success, true);
	});

	it('refuses 5000 levels of $and as too deep, an issue, trusted or not', () => {
		let filter: object = { name: 'x' };

		for (let level = 0; level < 5000; level++) filter = { $and: [filter] };

		for (const schema of [filterCodec(z.object({ name: z.string() })), filterCodec(z.object({ name: z.string() }), { untrusted: true })]) {
			assert.deepEqual(schema.safeParse(filter).error?.issues.map(issue => issue.message), ['The clause nests more than 200 levels deep']);
		}
	});

	it('reads a 10-segment path on z.json() and on a lazy union of itself in milliseconds', () => {
		const node: z.ZodType = z.lazy(() => z.union([z.array(node), z.array(z.array(node)), z.record(z.string(), node), z.object({ left: node, right: node }), z.string()]));
		const path = 'meta.k0.k1.k2.k3.k4.k5.k6.k7.k8';

		for (const model of [z.object({ meta: z.json() }), z.object({ meta: node })]) {
			const started = performance.now();

			assert.equal(filterCodec(model).safeParse({ [`${path}.0.left`]: { $gt: 'a' }, [path]: 1 }).success, true);
			assert.ok(performance.now() - started < 200, `took ${performance.now() - started}ms`);
		}
	});

	it('reads an object holding $ref and $id and more as no DBRef, so its fields can\'t pass a forbidden path', () => {
		const schema = filterCodec(z.object({ owner: z.object({ name: z.string(), secret: z.string() }) }), { forbiddenPaths: ['owner.secret'] });
		const notRef = Object.fromEntries([['$ref', 'users'], ['$id', 'x'], ['secret', 's']]);

		assert.equal(schema.safeParse({ owner: notRef }).success, false);
		assert.equal(schema.safeParse({ owner: Object.fromEntries([['$ref', 'users'], ['$id', 'x'], ['$db', 'd']]) }).success, true);
	});

	it('leaves a DBRef on a date or codec field as it is', () => {
		const ref = Object.fromEntries([['$ref', 'users'], ['$id', 'x']]);

		assert.deepEqual(request.parse({ where: { createdAt: ref, reviewedAt: { $eq: ref } } }), { where: { createdAt: ref, reviewedAt: { $eq: ref } } });
	});

	it('reports a forbidden path before a value that fails to convert', () => {
		const schema = filterCodec(roster, { forbiddenPaths: ['owner.name'] });
		const result = schema.safeParse({ 'createdAt': 'not a date', 'owner.name': 'x' });
		assert.deepEqual(result.error?.issues.map(issue => issue.path), [['owner', 'name'], ['createdAt']]);
	});

	it('takes only paths of the model', () => {
		// @ts-expect-error a misspelt path is not one of the model's
		filterCodec(account, { forbiddenPaths: ['authorizations.hsah'] });
	});

	it('refuses forbiddenPaths that is no list with a TypeError, where it would forbid nothing or each letter', () => {
		for (const [forbiddenPaths, kind] of [['config.password', 'a string'], [{ 0: 'config.password', length: 1 }, 'an object'], [{}, 'an object'], [1, 'a number']] as const) {
			assert.throws(() => filterCodec(account, { forbiddenPaths: forbiddenPaths as never }), { message: `filterCodec: expected forbiddenPaths to be a list, got ${kind}`, name: 'TypeError' });
		}
		// eslint-disable-next-line no-sparse-arrays -- The hole is what's tested.
		assert.throws(() => filterCodec(account, { forbiddenPaths: ['config.password', , 'name'] as never }), { message: 'filterCodec: expected forbiddenPaths to be a list without holes, found one at 1', name: 'TypeError' });
		assert.equal(filterCodec(account, { forbiddenPaths: null as never }).safeParse({ 'config.password': 'x' }).success, true);
	});
});

describe('filterCodec() and sparse lists', () => {
	it('refuses a sparse list without walking its holes, trusted or not', () => {
		const list: unknown[] = [];

		list.length = 2 ** 32 - 1;

		const started = performance.now();

		for (const options of [{}, { untrusted: true }, { forbiddenPaths: ['name'] as never }]) {
			assert.equal(filterCodec(z.object({ name: z.string(), tags: z.array(z.string()) }), options).safeParse({ tags: { $in: list } }).success, false);
		}
		assert.ok(performance.now() - started < 200, `took ${performance.now() - started}ms`);
	});
});

describe('filterCodec() issues from a refused clause', () => {
	it('carry the ClauseError code and the path in the filter, for a consumer to map', () => {
		const schema = z.object({ where: filterCodec(z.object({ name: z.string(), secret: z.string() }), { forbiddenPaths: ['secret'] }) });
		const issue = (where: unknown) => schema.safeParse({ where }).error?.issues[0] as undefined | { params?: unknown, path: unknown[] };

		assert.deepEqual(issue({ name: { $eq: 'a', b: 1 } }), { ...issue({ name: { $eq: 'a', b: 1 } }), params: { clauseCode: 'MixedOperators', clausePath: 'name' }, path: ['where', 'name'] });
		assert.deepEqual(issue({ name: { $like: 'a' } })?.params, { clauseCode: 'UnknownOperator', clausePath: 'name.$like' });
		assert.deepEqual(issue('name')?.params, { clauseCode: 'InvalidClause', clausePath: '' });
		// A forbidden path is the codec's own refusal, not a clause's.
		assert.equal(issue({ secret: 'x' })?.params, undefined);
	});
});

describe('filterCodec() and a reference\'s refusal', () => {
	it('reports it where the expression sits, not at a top-level __proto__', () => {
		const result = filterCodec(z.object({ name: z.string() })).safeParse({ $expr: { $eq: ['$$ROOT.__proto__', 1] } });

		assert.deepEqual(result.error?.issues.map(issue => ({ params: (issue as { params?: unknown }).params, path: issue.path })), [{ params: { clauseCode: 'UnsafeKey', clausePath: '$expr.$eq.0' }, path: ['$expr', '$eq', '0'] }]);
	});
});

describe('filterCodec() clause paths', () => {
	it('give a path code\'s position in the filter, $elemMatch included', () => {
		const result = filterCodec(z.object({ items: z.array(z.object({ a: z.string() })) })).safeParse({ items: { $elemMatch: { 'a.constructor': 1 } } });

		assert.deepEqual((result.error?.issues[0] as undefined | { params?: unknown })?.params, { clauseCode: 'UnsafeKey', clausePath: 'items.$elemMatch.a.constructor' });
	});
});

describe('filterCodec() and a tree', () => {
	it('throws, never an issue: a tree handed as a filter is the code\'s mistake', () => {
		const codec = filterCodec(z.object({ a: z.number() }));
		const tree = parseFilter({ a: 1 });

		assert.throws(() => z.decode(codec, tree as never), { message: 'filterCodec: expected a plain clause, got a parsed filter tree', name: 'TypeError' });
		assert.throws(() => z.decode(codec, { $and: [tree] } as never), { message: 'filterCodec: expected a plain clause, got one holding a parsed filter tree' });
		assert.throws(() => z.encode(codec, tree as never), TypeError);
	});
});
