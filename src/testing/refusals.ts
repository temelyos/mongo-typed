/**
 * The refusals a parse makes that the code it replaces may not have: each decided refusal by name, matched by the
 * `ClauseError` code it is refused with (and its path where that tells two apart), in the shape `differentialAsync`'s
 * `allow` takes, with seeds that reach each one. A migration spec spreads the ones its inputs reach.
 */
import type { ClauseErrorCode } from '../clauses/errors.js';
import type { InvalidClause } from './arbitraries.js';
import type { AllowedDifference, DifferentialCase } from './differential.js';

import { isClauseError } from '../clauses/errors.js';

/** A decided refusal, by name. */
export type ParseRefusal = 'depth' | 'mixed operators' | 'operand shape and arity' | 'path segments' | 'refused plans' | 'sparse lists' | 'top-level __proto__' | 'unknown operators' | 'unsafe keys';

interface RefusalSpec {
	codes: readonly ClauseErrorCode[],
	/** Where the refusal must sit, where its code alone doesn't tell it apart. */
	isAt?: (path: string) => boolean
}

const refusalSpecs: Readonly<Record<ParseRefusal, RefusalSpec>> = {
	'depth': { codes: ['NestingDepth'] },
	'mixed operators': { codes: ['MixedOperators'] },
	'operand shape and arity': { codes: ['InvalidOperand', 'InvalidVariable', 'UndefinedVariable'] },
	// An array filter's identifier, in a path (`$[Bad]`) or its filter.
	'path segments': { codes: ['EmptySegment', 'InvalidIdentifier', 'MalformedIndex', 'OperatorSegment', 'PositionalCount', 'PositionalInFilter'] },
	// mongod's planner refuses the filter whole; any other InvalidClause is a change of behaviour, never explained here.
	'refused plans': { codes: ['RefusedPlan'] },
	'sparse lists': { codes: ['SparseArray'] },
	'top-level __proto__': { codes: ['UnsafeKey'], isAt: path => path === '__proto__' },
	'unknown operators': { codes: ['UnknownOperator'] },
	'unsafe keys': { codes: ['UnsafeKey'], isAt: path => path !== '__proto__' }
};

function nest(depth: number): object {
	let object: object = { a: 1 };

	for (let level = 1; level < depth; level++) object = { a: object };

	return object;
}

function sparse(): unknown[] {
	const list: unknown[] = [1];

	list.length = 3;

	return list;
}

/** For each decided refusal, clauses a parse refuses with it: mix them into a spec's inputs so each allowance fires. */
export const PARSE_REFUSAL_SEEDS: Readonly<Record<ParseRefusal, readonly InvalidClause[]>> = {
	'depth': [{ code: 'NestingDepth', grammar: 'filter', raw: nest(201) }, { code: 'NestingDepth', grammar: 'document', raw: nest(181) }],
	'mixed operators': [{ code: 'MixedOperators', grammar: 'filter', raw: { a: { $eq: 2, b: 1 } } }],
	'operand shape and arity': [
		{ code: 'InvalidOperand', grammar: 'filter', raw: { a: { $size: -1 } } },
		{ code: 'InvalidOperand', grammar: 'expression', raw: { $eq: [1] } },
		{ code: 'UndefinedVariable', grammar: 'expression', raw: '$$foo' },
		{ code: 'InvalidVariable', grammar: 'expression', raw: { $let: { in: 1, vars: { ROOT: 1 } } } }
	],
	'path segments': [
		{ code: 'OperatorSegment', grammar: 'filter', raw: { 'a.$where': 1 } },
		{ code: 'PositionalInFilter', grammar: 'filter', raw: { 'a.$.b': 1 } },
		{ code: 'EmptySegment', grammar: 'update', raw: { $set: { 'a.': 1 } } },
		{ code: 'PositionalCount', grammar: 'update', raw: { $set: { 'a.$.b.$': 1 } } },
		{ code: 'InvalidIdentifier', grammar: 'update', raw: { $set: { 'a.$[Bad]': 1 } } }
	],
	'refused plans': [
		{ code: 'RefusedPlan', grammar: 'filter', raw: { $and: [{ loc: { $near: [0, 0] } }, { loc: { $near: [0, 0] } }] } },
		{ code: 'RefusedPlan', grammar: 'filter', raw: { $or: [{ loc: { $near: [0, 0] } }, { a: 1 }] } }
	],
	'sparse lists': [{ code: 'SparseArray', grammar: 'filter', raw: { a: { $in: sparse() } } }],
	'top-level __proto__': [{ code: 'UnsafeKey', grammar: 'filter', raw: JSON.parse('{"__proto__": {"name": "x"}}') }],
	'unknown operators': [{ code: 'UnknownOperator', grammar: 'filter', raw: { a: { $like: 1 } } }],
	'unsafe keys': [{ code: 'UnsafeKey', grammar: 'filter', raw: { 'owner.constructor': 'x' } }]
};

/**
 * The decided refusals `names` (all of them when left out) as `differentialAsync`'s `allow` entries: each explains a run
 * where the new function threw a `ClauseError` of its codes (at its path, where that matters) and the old didn't throw
 * the same. `differentialAsync` fails on an entry no input reaches, so pass the names a spec's inputs reach, or mix in
 * {@link PARSE_REFUSAL_SEEDS}.
 */
export function parseRefusals<TInput>(names: readonly ParseRefusal[] = Object.keys(refusalSpecs) as ParseRefusal[]): Record<string, AllowedDifference<TInput>> {
	return Object.fromEntries(names.map((name): [string, AllowedDifference<TInput>] => {
		const { codes, isAt } = refusalSpecs[name];

		return [name, ({ new: next, old }: DifferentialCase<TInput>) => {
			if (next.kind !== 'threw' || !isClauseError(next.error) || !codes.includes(next.error.code)) return false;
			if (isAt && !isAt(next.error.path)) return false;

			return !(old.kind === 'threw' && isClauseError(old.error) && old.error.code === next.error.code);
		}];
	}));
}
