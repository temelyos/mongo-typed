/**
 * The checks a filter operator's operand passes, by its rule in `FILTER_OPERATORS`, as mongod 8.0.17 reads them, with
 * its words. Each throws a `ClauseError`; none returns a node.
 */
import type { FilterOperand } from '../operators/filter.js';

import { BsonType, BsonTypeNumeric } from '../../bson-types.js';
import { ClauseError } from '../errors.js';
import { FILTER_OPERATORS, GEO_WITHIN_SHAPES, REGEX_FLAGS } from '../operators/filter.js';
import { bsonText, bsonType, isPlainObject, joinPath, ownEntries } from '../shared/objects.js';
import { assertLiteral, bsonClass, integerValue, numericValue } from '../shared/values.js';

const typeAliases: ReadonlySet<string> = new Set([...Object.keys(BsonType), 'number']);
const typeCodes: ReadonlySet<number> = new Set(Object.values(BsonTypeNumeric));
const geometryKeys: ReadonlySet<string> = new Set(Object.entries(FILTER_OPERATORS).filter(([, spec]) => spec.place === 'geometry').map(([key]) => key));
const distanceKeys: ReadonlySet<string> = new Set(['$maxDistance', '$minDistance']);
const textKeys: Readonly<Record<string, 'boolean' | 'string'>> = { $caseSensitive: 'boolean', $diacriticSensitive: 'boolean', $language: 'string', $search: 'string' };

/** The keywords mongod's `$jsonSchema` takes (https://www.mongodb.com/docs/v8.0/reference/operator/query/jsonSchema/). */
const jsonSchemaKeywords: ReadonlySet<string> = new Set([
	'additionalItems', 'additionalProperties', 'allOf', 'anyOf', 'bsonType', 'dependencies', 'description', 'enum', 'exclusiveMaximum', 'exclusiveMinimum', 'items', 'maximum', 'maxItems',
	'maxLength', 'maxProperties', 'minimum', 'minItems', 'minLength', 'minProperties', 'multipleOf', 'not', 'oneOf', 'pattern', 'patternProperties', 'properties', 'required', 'title', 'type', 'uniqueItems'
]);

/** Refuses the operators of one condition where they don't go together, as mongod refuses them. */
export function assertConditionShape(entries: readonly [string, unknown][], at: string, path: string): void {
	const ops = entries.map(([op]) => op);
	const near = ops.filter(op => op === '$near' || op === '$nearSphere');

	if (ops.includes('$options') && !ops.includes('$regex')) throw new ClauseError('InvalidOperand', at, '$options needs a $regex');

	const regex = entries.find(([op]) => op === '$regex')?.[1];

	if (regex instanceof RegExp && regex.flags !== '' && ops.includes('$options')) throw new ClauseError('InvalidOperand', at, 'options set in both $regex and $options');

	if (near.length > 0) {
		if (ops[0] !== near[0]) throw new ClauseError('InvalidOperand', at, `near must be first in: ${bsonText(Object.fromEntries(entries))}`);
		if (near.length > 1) throw new ClauseError('InvalidOperand', at, `geo near accepts just one argument when querying for a GeoJSON point. Extra field found: ${near[1]}`);

		const extra = ops.slice(1).find(op => !distanceKeys.has(op));

		if (extra !== undefined) throw new ClauseError('InvalidOperand', at, `can't parse extra field: ${extra}`);
	} else {
		const distance = ops.find(op => distanceKeys.has(op));

		if (distance !== undefined && !ops.some(op => (FILTER_OPERATORS as Record<string, { isAlone?: true }>)[op]?.isAlone)) throw new ClauseError('UnknownOperator', at, `unknown operator: ${distance}`);
	}

	const alone = ops.find(op => (FILTER_OPERATORS as Record<string, { isAlone?: true }>)[op]?.isAlone);

	if (alone !== undefined && ops.length > 1) throw new ClauseError('InvalidOperand', at, `can't parse extra field: ${ops.find(op => op !== alone)} beside ${alone} on '${path}'`);
}

/** Refuses `operand` of field operator `op` where mongod refuses it. */
export function assertFieldOperand(rule: FilterOperand, op: string, operand: unknown, at: string, path: string): void {
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);

	switch (rule) {
		case 'bits': {
			if (bsonClass(operand) === 'Binary') return;
			if (Array.isArray(operand)) {
				for (const [index, position] of operand.entries()) {
					const integer = integerValue(position);

					if (integer === undefined) throw invalid(`Failed to parse bit position. Expected an integer: ${index}: ${bsonText(position)}`);
					if (integer < 0) throw invalid(`Failed to parse bit position. Expected a non-negative number in: ${index}: ${bsonText(position)}`);
				}
				return;
			}

			const number = numericValue(operand);

			if (number === undefined) throw invalid(`${path} takes an Array, a number, or a BinData but received: ${op}: ${bsonText(operand)}`);
			if (!Number.isInteger(number)) throw invalid(`Expected an integer: ${op}: ${bsonText(operand)}`);
			if (number < 0) throw invalid(`Expected a non-negative number in: ${op}: ${bsonText(operand)}`);
			return;
		}
		case 'distance':
			if (numericValue(operand) === undefined) throw invalid(`${op} must be a number`);
			return;
		case 'equality':
			assertLiteral(operand, at);
			return;
		case 'exists':
			assertLiteral(operand, at);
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
			if (Math.trunc(divisor) === 0) throw invalid('divisor cannot be 0');
			if (remainder === undefined) throw invalid('malformed mod, remainder not a number');
			if (!Number.isFinite(remainder)) throw invalid('malformed mod, remainder value is invalid :: caused by :: Unable to coerce NaN/Inf to integral type');
			return;
		}
		case 'near':
			if (Array.isArray(operand)) {
				assertLiteral(operand, at);
				return;
			}
			if (!isPlainObject(operand) || !Object.hasOwn(operand, '$geometry')) throw invalid(`${op} needs a legacy point or a $geometry`);

			for (const [key, value] of ownEntries(operand)) {
				if (key !== '$geometry' && !distanceKeys.has(key)) throw invalid(`geo near accepts just one argument when querying for a GeoJSON point. Extra field found: ${key}`);
				if (distanceKeys.has(key) && numericValue(value) === undefined) throw invalid(`${key} must be a number`);
			}
			assertLiteral(operand['$geometry'], joinPath(at, '$geometry'));
			return;
		case 'options':
			if (typeof operand !== 'string') throw invalid('$options has to be a string');

			for (const flag of operand) {
				if (!REGEX_FLAGS.includes(flag)) throw invalid(` invalid flag in regex options: ${flag}`);
			}
			return;
		case 'range':
			if (operand instanceof RegExp) throw invalid(op === '$ne' ? 'Can\'t have regex as arg to $ne.' : `Can't have RegEx as arg to non-equality predicate over field '${path}'.`);
			assertLiteral(operand, at);
			return;
		case 'regex':
			if (typeof operand !== 'string' && !(operand instanceof RegExp)) throw invalid('$regex has to be a string');
			return;
		case 'size': {
			const number = numericValue(operand);

			if (number === undefined) throw invalid(`Failed to parse $size. Expected a number in: $size: ${bsonText(operand)}`);
			if (!Number.isInteger(number)) throw invalid(`Failed to parse $size. Expected an integer: $size: ${bsonText(operand)}`);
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
			assertLiteral(operand, at);
			return;
		default:
			return;
	}
}

function assertGeometry(op: string, operand: unknown, at: string, shapes: readonly string[]): void {
	if (!isPlainObject(operand)) throw new ClauseError('InvalidOperand', at, 'geometry must be an object');

	const keys = Object.keys(operand);

	if (keys.length === 0) throw new ClauseError('InvalidOperand', at, 'geo query doesn\'t have any geometry');
	if (keys.length > 1) throw new ClauseError('InvalidOperand', at, `${op} doesn't accept multiple shapes ${op}: ${bsonText(operand)}`);

	const [shape] = keys as [string];

	if (!geometryKeys.has(shape)) throw new ClauseError('InvalidOperand', at, `unknown geo specifier: ${shape}: ${bsonText(operand[shape])}`);
	if (!shapes.includes(shape)) throw new ClauseError('InvalidOperand', at, `${op} not supported with provided geometry: ${bsonText({ [op]: operand })}`);

	assertLiteral(operand[shape], joinPath(at, shape));
}

/** A `$jsonSchema` and every schema below it hold only the keywords mongod takes. */
function assertJsonSchema(schema: Record<string, unknown>, at: string): void {
	for (const [keyword, value] of ownEntries(schema)) {
		if (!jsonSchemaKeywords.has(keyword)) throw new ClauseError('InvalidOperand', joinPath(at, keyword), `Unknown $jsonSchema keyword: ${keyword}`);

		const below = keyword === 'properties' || keyword === 'patternProperties' || keyword === 'dependencies'
			? isPlainObject(value) ? Object.values(value).filter(isPlainObject) : []
			: keyword === 'allOf' || keyword === 'anyOf' || keyword === 'oneOf' || keyword === 'items'
				? (Array.isArray(value) ? value : [value]).filter(isPlainObject)
				: keyword === 'not' || keyword === 'additionalProperties' || keyword === 'additionalItems' ? [value].filter(isPlainObject) : [];

		for (const subschema of below) assertJsonSchema(subschema, joinPath(at, keyword));
	}
}

/** Refuses `operand` of top-level operator `op` where mongod refuses it. */
export function assertTopOperand(rule: FilterOperand, op: string, operand: unknown, at: string): void {
	const invalid = (detail: string) => new ClauseError('InvalidOperand', at, detail);

	switch (rule) {
		case 'comment':
			assertLiteral(operand, at);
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
			return;
		}
		case 'where':
			if (typeof operand !== 'string' && typeof operand !== 'function' && bsonClass(operand) !== 'Code') throw invalid('$where got bad type');
			return;
		default:
			return;
	}
}
