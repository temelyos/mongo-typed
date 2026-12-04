/**
 * The checks a filter operator's operand passes, by its rule in `FILTER_OPERATORS`, as mongod 8.0.17 reads them, with
 * its words. Each throws a `ClauseError`; none returns a node.
 */
import type { FilterOperandKind } from '../operators/filter.js';

import { BsonType, BsonTypeNumeric } from '../../bson-types.js';
import { ClauseError } from '../errors.js';
import { FILTER_OPERATORS, GEO_WITHIN_SHAPES, REGEX_FLAGS } from '../operators/filter.js';
import { isSameBson } from '../same-value.js';
import { bsonText, bsonType, isPlainObject, joinPath, ownEntries } from '../shared/objects.js';
import { assertGeoLiteral, assertInValue, bsonClass, integerValue, isRegex, numericValue } from '../shared/values.js';

/** A JSON Schema keyword's value, as mongod checks it. */
type KeywordValue = 'boolean' | 'boolOrSchema' | 'bsonType' | 'dependencies' | 'enum' | 'items' | 'nonNegative' | 'number' | 'object' | 'patternProperties' | 'properties' | 'required' | 'schema' | 'schemas' | 'string' | 'type';

const typeAliases: ReadonlySet<string> = new Set([...Object.keys(BsonType), 'number']);
const typeCodes: ReadonlySet<number> = new Set(Object.values(BsonTypeNumeric));
const geometryKeys: ReadonlySet<string> = new Set(Object.entries(FILTER_OPERATORS).filter(([, spec]) => spec.place === 'geometry').map(([key]) => key));
const distanceKeys: ReadonlySet<string> = new Set(['$maxDistance', '$minDistance']);
const textKeys: Readonly<Record<string, 'boolean' | 'string'>> = { $caseSensitive: 'boolean', $diacriticSensitive: 'boolean', $language: 'string', $search: 'string' };

/**
 * The keywords mongod's `$jsonSchema` takes (https://www.mongodb.com/docs/v8.0/reference/operator/query/jsonSchema/),
 * with `encrypt` and `encryptMetadata` of queryable encryption, each by the value it takes.
 */
const jsonSchemaKeywords: Readonly<Record<string, KeywordValue>> = {
	additionalItems: 'boolOrSchema',
	additionalProperties: 'boolOrSchema',
	allOf: 'schemas',
	anyOf: 'schemas',
	bsonType: 'bsonType',
	dependencies: 'dependencies',
	description: 'string',
	encrypt: 'object',
	encryptMetadata: 'object',
	enum: 'enum',
	exclusiveMaximum: 'boolean',
	exclusiveMinimum: 'boolean',
	items: 'items',
	maximum: 'number',
	maxItems: 'nonNegative',
	maxLength: 'nonNegative',
	maxProperties: 'nonNegative',
	minimum: 'number',
	minItems: 'nonNegative',
	minLength: 'nonNegative',
	minProperties: 'nonNegative',
	multipleOf: 'number',
	not: 'schema',
	oneOf: 'schemas',
	pattern: 'string',
	patternProperties: 'patternProperties',
	properties: 'properties',
	required: 'required',
	title: 'string',
	type: 'type',
	uniqueItems: 'boolean'
};

/** The JSON types `$jsonSchema`'s `type` takes; `integer` it names as unsupported. */
const jsonTypes: ReadonlySet<string> = new Set(['array', 'boolean', 'null', 'number', 'object', 'string']);

/** The languages a version 3 text index stems (https://www.mongodb.com/docs/v8.0/reference/text-search-languages/), by name and code. */
const textLanguages: ReadonlySet<string> = new Set([
	'da', 'danish', 'de', 'dutch', 'en', 'english', 'es', 'fi', 'finnish', 'fr', 'french', 'german', 'hu', 'hungarian', 'it', 'italian', 'nb', 'nl', 'none', 'norwegian', 'portuguese',
	'pt', 'ro', 'romanian', 'ru', 'russian', 'spanish', 'sv', 'swedish', 'tr', 'turkish'
]);

/** The specifiers of `$geoWithin` a list of points spells, and the least number of points each takes. */
const legacyShapes: Readonly<Record<string, number>> = { $box: 2, $center: 2, $centerSphere: 2, $polygon: 3 };

/** 2^63: an integer mongod coerces to a 64-bit one is below it. */
const INT64_LIMIT = 2 ** 63;
const INT32_MAX = 2 ** 31 - 1;

/** Refuses the operators of one condition where they don't go together, as mongod refuses them. */
export function assertConditionShape(entries: readonly [string, unknown][], at: string, path: string): void {
	const ops = entries.map(([op]) => op);
	const near = ops.filter(op => op === '$near' || op === '$nearSphere');

	if (ops.includes('$options') && !ops.includes('$regex')) throw new ClauseError('InvalidOperand', at, '$options needs a $regex');

	const regex = entries.find(([op]) => op === '$regex')?.[1];

	const flags = regex instanceof RegExp ? regex.flags : isRegex(regex) ? String((regex as { options?: unknown }).options ?? '') : '';

	if (flags !== '' && ops.includes('$options')) throw new ClauseError('InvalidOperand', at, 'options set in both $regex and $options');

	if (near.length > 0) {
		// A distance before the near is an operator of nothing to mongod; anything else before it it prints.
		if (distanceKeys.has(ops[0]!)) throw new ClauseError('UnknownOperator', at, `unknown operator: ${ops[0]}`);
		if (ops[0] !== near[0]) throw new ClauseError('InvalidOperand', at, `near must be first in: ${bsonText(Object.fromEntries(entries))}`);
		if (near.length > 1) throw new ClauseError('InvalidOperand', at, `geo near accepts just one argument when querying for a GeoJSON point. Extra field found: ${near[1]}`);

		const extra = ops.slice(1).find(op => !distanceKeys.has(op));

		if (extra !== undefined) throw new ClauseError('InvalidOperand', at, `can't parse extra field: ${extra}`);

		const [, point] = entries[0]!;
		const sibling = entries[1];

		// A GeoJSON point takes its distances inside the operand; a legacy one beside it.
		if (sibling && isPlainObject(point) && Object.hasOwn(point, '$geometry')) {
			throw new ClauseError('InvalidOperand', at, `geo near accepts just one argument when querying for a GeoJSON point. Extra field found: ${sibling[0]}: ${bsonText(sibling[1])}`);
		}
	} else {
		const distance = ops.find(op => distanceKeys.has(op));

		if (distance !== undefined && !ops.some(op => (FILTER_OPERATORS as Record<string, { isAlone?: true }>)[op]?.isAlone)) throw new ClauseError('UnknownOperator', at, `unknown operator: ${distance}`);
	}

	const alone = ops.find(op => (FILTER_OPERATORS as Record<string, { isAlone?: true }>)[op]?.isAlone);

	if (alone !== undefined && ops.length > 1) throw new ClauseError('InvalidOperand', at, `can't parse extra field: ${ops.find(op => op !== alone)} beside ${alone} on '${path}'`);
}

/** Refuses a GeoJSON `$geometry` without its coordinates (or a collection without its geometries), in mongod's words. */
function assertCoordinates(geometry: unknown, at: string, prefix = ''): void {
	if (!isPlainObject(geometry)) return;

	const type = geometry['type'];
	const key = type === 'GeometryCollection' ? 'geometries' : 'coordinates';

	if (typeof type !== 'string' || Object.hasOwn(geometry, key)) return;
	if (type === 'Point') throw new ClauseError('InvalidOperand', at, `${prefix}Point must be an array or object, instead got type missing`);

	throw new ClauseError('InvalidOperand', at, `${prefix}${type} ${key} must be an array, instead got type missing`);
}

/** Refuses `operand` of field operator `op` where mongod refuses it. */
export function assertFieldOperand(rule: FilterOperandKind, op: string, operand: unknown, at: string, path: string): void {
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);

	switch (rule) {
		case 'bits': {
			if (bsonClass(operand) === 'Binary') return;
			if (Array.isArray(operand)) {
				for (const [index, position] of operand.entries()) {
					const integer = integerValue(position);

					if (integer === undefined) throw invalid(`Failed to parse bit position. Expected an integer: ${index}: ${bsonText(position)}`);
					if (integer < 0) throw invalid(`Failed to parse bit position. Expected a non-negative number in: ${index}: ${bsonText(position)}`);
					if (integer > INT32_MAX) throw invalid(`Failed to parse bit position. Cannot represent ${index}: ${typeof position === 'number' ? `${integer}.0` : bsonText(position)} in an int`);
				}
				return;
			}

			const number = numericValue(operand);

			if (number === undefined) throw invalid(`${path} takes an Array, a number, or a BinData but received: ${op}: ${bsonText(operand)}`);
			if (!Number.isInteger(number)) throw invalid(`Expected an integer: ${op}: ${bsonText(operand)}`);
			if (number < 0) throw invalid(`Expected a non-negative number in: ${op}: ${bsonText(operand)}`);
			if (!fitsInt64(operand)) throw invalid(`Cannot represent as a 64-bit integer: ${op}: ${bsonText(operand)}`);
			return;
		}
		case 'distance':
			if (numericValue(operand) === undefined) throw invalid(`${op} must be a number`);
			return;
		case 'equality':
		case 'exists':
			return;
		case 'geoIntersects':
			assertGeometry(op, operand, at, ['$geometry']);
			return;
		case 'geoWithin':
			assertGeometry(op, operand, at, GEO_WITHIN_SHAPES);
			return;
		case 'mod': {
			if (!Array.isArray(operand)) throw invalid('malformed mod, needs to be an array');
			if (operand.length < 2) throw invalid('malformed mod, not enough elements');
			if (operand.length > 2) throw invalid('malformed mod, too many elements');

			const [divisor, remainder] = operand.map(numericValue);

			if (divisor === undefined) throw invalid('malformed mod, divisor not a number');
			if (!Number.isFinite(divisor)) throw invalid('malformed mod, divisor value is invalid :: caused by :: Unable to coerce NaN/Inf to integral type');
			if (Math.abs(divisor) >= INT64_LIMIT) throw invalid('malformed mod, divisor value is invalid :: caused by :: Out of bounds coercing to integral value');
			if (Math.trunc(divisor) === 0) throw invalid('divisor cannot be 0');
			if (remainder === undefined) throw invalid('malformed mod, remainder not a number');
			if (!Number.isFinite(remainder)) throw invalid('malformed mod, remainder value is invalid :: caused by :: Unable to coerce NaN/Inf to integral type');
			if (Math.abs(remainder) >= INT64_LIMIT) throw invalid('malformed mod, remainder value is invalid :: caused by :: Out of bounds coercing to integral value');
			return;
		}
		case 'near': {
			// A legacy point: a list or an object of two numbers first, `[x, y]` or `{ x, y }`.
			const legacy = Array.isArray(operand) ? operand : isPlainObject(operand) && !Object.hasOwn(operand, '$geometry') ? Object.values(operand) : undefined;

			if (legacy) {
				if (legacy.length < 2 || numericValue(legacy[0]) === undefined || numericValue(legacy[1]) === undefined) throw invalid('$geometry is required for geo near query');
				assertGeoLiteral(operand, at);
				return;
			}
			if (!isPlainObject(operand)) throw invalid(`${op} needs a legacy point or a $geometry`);

			for (const [key, value] of ownEntries(operand)) {
				if (key !== '$geometry' && !distanceKeys.has(key)) throw invalid(`geo near accepts just one argument when querying for a GeoJSON point. Extra field found: ${key}`);
				if (distanceKeys.has(key) && numericValue(value) === undefined) throw invalid(`${key} must be a number`);
			}

			const geometry = operand['$geometry'];
			const type = isPlainObject(geometry) ? geometry['type'] : undefined;

			if (type !== 'Point') throw invalid(`invalid point in geo near query $geometry argument: ${bsonText(geometry)}  Expected geojson geometry with type Point, but got type ${String(type)}`);
			assertCoordinates(geometry, at, `invalid point in geo near query $geometry argument: ${bsonText(geometry)}  `);
			assertGeoLiteral(geometry, joinPath(at, '$geometry'));
			return;
		}
		case 'options':
			if (typeof operand !== 'string') throw invalid('$options has to be a string');

			for (const flag of operand) {
				if (!REGEX_FLAGS.includes(flag)) throw invalid(` invalid flag in regex options: ${flag}`);
			}
			return;
		case 'range':
			if (isRegex(operand)) throw invalid(op === '$ne' ? 'Can\'t have regex as arg to $ne.' : `Can't have RegEx as arg to non-equality predicate over field '${path}'.`);
			return;
		case 'regex':
			// The pattern is mongod's (PCRE2's) to judge: JavaScript reads some of its patterns otherwise.
			if (typeof operand !== 'string' && !isRegex(operand)) throw invalid('$regex has to be a string');
			return;
		case 'size': {
			const number = numericValue(operand);

			if (number === undefined) throw invalid(`Failed to parse $size. Expected a number in: $size: ${bsonText(operand)}`);
			if (!Number.isInteger(number)) throw invalid(`Failed to parse $size. Expected an integer: $size: ${bsonText(operand)}`);
			if (Math.abs(number) > 2 ** 31 - 1) throw invalid(`Failed to parse $size. Cannot represent $size: ${typeof operand === 'number' ? `${number}.0` : bsonText(operand)} in an int`);
			if (number < 0) throw invalid(`Failed to parse $size. Expected a non-negative number in: $size: ${bsonText(operand)}`);
			return;
		}
		case 'type': {
			const types = Array.isArray(operand) ? operand : [operand];

			if (types.length === 0) throw invalid(`${path} must match at least one type`);

			for (const type of types) {
				if (typeof type === 'string') {
					if (!typeAliases.has(type)) throw invalid(`Unknown type name alias: ${type}`);
				} else {
					const code = numericValue(type);

					if (code === undefined) throw invalid('type must be represented as a number or a string');
					if (!typeCodes.has(code)) throw invalid(`Invalid numerical type code: ${bsonText(type)}`);
				}
			}
			return;
		}
		case 'values':
			if (!Array.isArray(operand)) throw invalid(`${op} needs an array`);
			for (const [index, item] of operand.entries()) assertInValue(item, joinPath(at, String(index)));
			return;
		default:
			return;
	}
}

function assertGeometry(op: string, operand: unknown, at: string, shapes: readonly string[]): void {
	if (!isPlainObject(operand)) throw new ClauseError('InvalidOperand', at, 'geometry must be an object');

	const keys = Object.keys(operand);

	if (keys.length === 0) throw new ClauseError('InvalidOperand', at, 'geo query doesn\'t have any geometry');
	if (keys.length > 1) throw new ClauseError('InvalidOperand', at, `${op} doesn't accept multiple shapes: ${keys.join(', ')}`);

	const [shape] = keys as [string];

	if (!geometryKeys.has(shape)) throw new ClauseError('InvalidOperand', at, `unknown geo specifier: ${shape}: ${bsonText(operand[shape])}`);
	if (!shapes.includes(shape)) throw new ClauseError('InvalidOperand', at, `${op} not supported with provided geometry: ${shape}`);

	const points = legacyShapes[shape];
	const value = operand[shape];

	if (points !== undefined && !Array.isArray(value)) throw new ClauseError('InvalidOperand', at, `unknown geo specifier: ${shape}: ${bsonText(value)}`);
	if (shape === '$polygon' && (value as unknown[]).length < points!) throw new ClauseError('InvalidOperand', at, `Polygon must have at least 3 points, instead got ${(value as unknown[]).length} vertices`);

	if (shape === '$geometry') assertCoordinates(value, at);
	assertGeoLiteral(value, joinPath(at, shape));
}

/** A `$jsonSchema` and every schema below it hold only the keywords mongod takes, each with a value it takes. */
function assertJsonSchema(schema: Record<string, unknown>, at: string): void {
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);

	if (Object.hasOwn(schema, 'type') && Object.hasOwn(schema, 'bsonType')) throw invalid('Cannot specify both $jsonSchema keywords \'type\' and \'bsonType\'');
	for (const typed of ['bsonType', 'type']) {
		if (Object.hasOwn(schema, 'encrypt') && Object.hasOwn(schema, typed)) throw invalid(`$jsonSchema keyword 'encrypt' cannot be used in conjunction with '${typed}', 'encrypt' implies type 'bsonType::BinData'`);
	}

	for (const bound of ['maximum', 'minimum']) {
		const exclusive = `exclusive${bound[0]!.toUpperCase()}${bound.slice(1)}`;

		if (Object.hasOwn(schema, exclusive) && !Object.hasOwn(schema, bound)) throw invalid(`$jsonSchema keyword '${bound}' must be a present if ${exclusive} is present`);
	}

	for (const [keyword, value] of ownEntries(schema)) {
		if (!Object.hasOwn(jsonSchemaKeywords, keyword)) throw new ClauseError('InvalidOperand', joinPath(at, keyword), `Unknown $jsonSchema keyword: ${keyword}`);

		assertKeywordValue(keyword, value, joinPath(at, keyword));

		const below = keyword === 'properties' || keyword === 'patternProperties' || keyword === 'dependencies'
			? isPlainObject(value) ? Object.values(value).filter(isPlainObject) : []
			: keyword === 'allOf' || keyword === 'anyOf' || keyword === 'oneOf' || keyword === 'items'
				? (Array.isArray(value) ? value : [value]).filter(isPlainObject)
				: keyword === 'not' || keyword === 'additionalProperties' || keyword === 'additionalItems' ? [value].filter(isPlainObject) : [];

		for (const subschema of below) assertJsonSchema(subschema, joinPath(at, keyword));
	}
}

/** Refuses `value` of `$jsonSchema` keyword `keyword` where mongod refuses it, in its words. */
function assertKeywordValue(keyword: string, value: unknown, at: string): void {
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);
	const mustBe = (what: string) => invalid(`$jsonSchema keyword '${keyword}' must be ${what}`);
	const assertTypes = (isKnown: (type: string) => void) => {
		const types = Array.isArray(value) ? value : [value];

		if (types.length === 0) throw invalid(`$jsonSchema keyword '${keyword}' must name at least one type`);

		for (const [index, type] of types.entries()) {
			if (typeof type !== 'string') throw mustBe('a string or an array of strings');
			isKnown(type);
			if (types.indexOf(type) !== index) throw invalid(`$jsonSchema keyword '${keyword}' has duplicate value: ${type}`);
		}
	};

	switch (jsonSchemaKeywords[keyword]) {
		case 'boolean':
			if (typeof value !== 'boolean') throw mustBe('a boolean');
			return;
		case 'boolOrSchema':
			if (typeof value !== 'boolean' && !isPlainObject(value)) throw invalid(`$jsonSchema keyword '${keyword}' must be either an object or a boolean, but got a(n) ${bsonType(value)}`);
			return;
		case 'bsonType':
			assertTypes((type) => {
				if (!typeAliases.has(type)) throw invalid(`Unknown type name alias: ${type}`);
			});
			return;
		case 'dependencies':
			if (!isPlainObject(value)) throw mustBe('an object');

			for (const [name, dependency] of ownEntries(value)) {
				if (!isPlainObject(dependency) && !Array.isArray(dependency)) throw invalid(`property '${name}' in $jsonSchema keyword '${keyword}' must be either an object or an array`);
				if (Array.isArray(dependency) && dependency.length === 0) throw invalid(`property '${name}' in $jsonSchema keyword '${keyword}' cannot be an empty array`);

				for (const [index, field] of (Array.isArray(dependency) ? dependency : []).entries()) {
					if (typeof field !== 'string') throw invalid(`array '${name}' in $jsonSchema keyword '${keyword}' can only contain strings, but found element of type: ${bsonType(field)}`);
					if ((dependency as unknown[]).indexOf(field) !== index) throw invalid(`array '${name}' in $jsonSchema keyword '${keyword}' contains duplicate element: ${field}`);
				}
			}
			return;
		case 'enum':
			if (!Array.isArray(value)) throw mustBe('an array');
			if (value.length === 0) throw invalid(`$jsonSchema keyword '${keyword}' cannot be an empty array`);
			// mongod finds duplicates whatever the order of their keys.
			if (value.some((item, index) => value.findIndex(other => isSameUnordered(other, item)) !== index)) throw invalid(`$jsonSchema keyword '${keyword}' array cannot contain duplicate values.`);
			return;
		case 'items':
			if (!Array.isArray(value) && !isPlainObject(value)) throw invalid(`$jsonSchema keyword '${keyword}' must be an array or an object, not ${bsonType(value)}`);

			for (const item of Array.isArray(value) ? value : []) {
				if (!isPlainObject(item)) throw invalid(`$jsonSchema keyword '${keyword}' requires that each element of the array is an object, but found a ${bsonType(item)}`);
			}
			return;
		case 'nonNegative': {
			const number = numericValue(value);

			if (number === undefined) throw mustBe('a number');
			if (!fitsInt64(value)) throw invalid(`Cannot represent as a 64-bit integer: ${keyword}: ${bsonText(value)}`);
			if (!Number.isInteger(number)) throw invalid(`Expected an integer: ${keyword}: ${bsonText(value)}`);
			if (number < 0) throw invalid(`Expected a non-negative number in: ${keyword}: ${bsonText(value)}`);
			return;
		}
		case 'number':
			if (numericValue(value) === undefined) throw mustBe('a number');
			if (keyword === 'multipleOf' && numericValue(value)! <= 0) throw invalid(`$jsonSchema keyword '${keyword}' must have a positive value`);
			return;
		case 'object':
			if (!isPlainObject(value)) throw mustBe('an object');
			return;
		case 'patternProperties':
			if (!isPlainObject(value)) throw mustBe('an object');

			for (const [name, schema] of ownEntries(value)) {
				if (!isPlainObject(schema)) throw invalid(`$jsonSchema keyword '${keyword}' has property '${name}' which is not an object`);
			}
			return;
		case 'properties':
			if (!isPlainObject(value)) throw mustBe('an object');

			for (const [name, schema] of ownEntries(value)) {
				if (!isPlainObject(schema)) throw invalid(`Nested schema for $jsonSchema property '${name}' must be an object`);
			}
			return;
		case 'required':
			if (!Array.isArray(value)) throw invalid(`$jsonSchema keyword '${keyword}' must be an array, but found an element of type ${bsonType(value)}`);
			if (value.length === 0) throw invalid(`$jsonSchema keyword '${keyword}' cannot be an empty array`);
			if (value.some(name => typeof name !== 'string')) throw invalid(`$jsonSchema keyword '${keyword}' must be an array of strings`);
			if (new Set(value).size !== value.length) throw invalid(`$jsonSchema keyword '${keyword}' array cannot contain duplicate values`);
			return;
		case 'schema':
			if (!isPlainObject(value)) throw mustBe('an object');
			return;
		case 'schemas':
			if (!Array.isArray(value)) throw mustBe('an array');
			if (value.length === 0) throw invalid(`$jsonSchema keyword '${keyword}' must be a non-empty array`);

			for (const item of value) {
				if (!isPlainObject(item)) throw invalid(`$jsonSchema keyword '${keyword}' must be an array of objects, but found an element of type ${bsonType(item)}`);
			}
			return;
		case 'string':
			if (typeof value !== 'string') throw keyword === 'pattern' ? mustBe('a string') : mustBe('of type string');
			return;
		case 'type':
			assertTypes((type) => {
				if (type === 'integer') throw invalid('$jsonSchema type \'integer\' is not currently supported.');
				if (!jsonTypes.has(type)) throw invalid(`Unknown type name alias: ${type}`);
			});
			return;
		default:
			return;
	}
}

/** Refuses `operand` of top-level operator `op` where mongod refuses it. */
export function assertTopOperand(rule: FilterOperandKind, op: string, operand: unknown, at: string): void {
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);

	switch (rule) {
		case 'comment':
			return;
		case 'jsonSchema':
			if (!isPlainObject(operand)) throw invalid('$jsonSchema must be an object');
			assertJsonSchema(operand, at);
			return;
		case 'sampleRate': {
			const rate = numericValue(operand);

			if (rate === undefined) throw invalid('argument to $sampleRate must be a numeric type');
			if (!(rate >= 0 && rate <= 1)) throw invalid('numeric argument to $sampleRate must be in [0, 1]');
			return;
		}
		case 'text': {
			if (!isPlainObject(operand)) throw invalid('$text expects an object');

			for (const [key, value] of ownEntries(operand)) {
				const type = textKeys[key];

				if (type === undefined || !Object.hasOwn(textKeys, key)) throw invalid('extra fields in $text');
				if (typeof value !== type) throw invalid(`"${key}" had the wrong type. Expected ${type === 'boolean' ? 'bool' : 'string'}, found ${bsonType(value)}`);
			}
			if (!Object.hasOwn(operand, '$search')) throw invalid('Missing expected field "$search"');

			const language = operand['$language'];

			if (typeof language === 'string' && language !== '' && !textLanguages.has(language.toLowerCase())) throw invalid(`unsupported language: "${language}" for text index version 3`);
			return;
		}
		case 'where':
			if (typeof operand !== 'string' && typeof operand !== 'function' && bsonClass(operand) !== 'Code') throw invalid('$where got bad type');
			return;
		default:
			return;
	}
}

/** Whether a whole number fits a 64-bit integer: a Long always; a Decimal128 by its digits; any other by its value. */
function fitsInt64(value: unknown): boolean {
	if (bsonClass(value) === 'Long') return true;
	if (bsonClass(value) === 'Decimal128' && /^[+-]?\d+$/.test(String(value))) {
		const integer = BigInt(String(value));

		return integer < 2n ** 63n && integer >= -(2n ** 63n);
	}

	const number = numericValue(value);

	return number === undefined || Math.abs(number) < INT64_LIMIT;
}

/**
 * Whether `a` and `b` are one value as mongod's `$jsonSchema` `enum` compares them: a document's keys in any order, a
 * `Map` of string keys read as the document of its entries.
 */
function isSameUnordered(a: unknown, b: unknown): boolean {
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => isSameUnordered(item, b[index]));

	const left = unorderedFields(a);
	const right = unorderedFields(b);

	if (left && right) return left.size === right.size && [...left].every(([key, item]) => right.has(key) && isSameUnordered(item, right.get(key)));

	return isSameBson(a, b);
}

/** A document's fields by key: a plain object's, or a `Map`'s whose keys are all strings, as the driver sends one. */
function unorderedFields(value: unknown): ReadonlyMap<string, unknown> | undefined {
	if (isPlainObject(value)) return new Map(ownEntries(value));
	if (value instanceof Map && [...value.keys()].every(key => typeof key === 'string')) return value as Map<string, unknown>;

	return undefined;
}
