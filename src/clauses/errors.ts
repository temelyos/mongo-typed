/**
 * Why a clause was refused. The union is fixed: adding a code is a minor release, so a consumer mapping each code onto
 * its own errors can check it maps every one.
 */
export type ClauseErrorCode =
	| 'DuplicateArrayFilter'
	| 'EmptySegment'
	| 'InvalidClause'
	| 'InvalidIdentifier'
	| 'InvalidOperand'
	| 'InvalidVariable'
	| 'MalformedIndex'
	| 'MatchedTwice'
	| 'MissingArrayFilter'
	| 'MixedOperators'
	| 'NestingDepth'
	| 'NotPlainData'
	| 'OperatorSegment'
	| 'PathConflict'
	| 'PipelineField'
	| 'PipelineStage'
	| 'PositionalCount'
	| 'PositionalInFilter'
	| 'RefusedPlan'
	| 'RenameTarget'
	| 'SparseArray'
	| 'TransformRefused'
	| 'UndefinedVariable'
	| 'UnknownOperator'
	| 'UnsafeKey'
	| 'UnusedArrayFilter';

/** Every {@link ClauseErrorCode}, for a consumer's exhaustive mapping spec. */
export const CLAUSE_ERROR_CODES: readonly ClauseErrorCode[] = [
	'DuplicateArrayFilter',
	'EmptySegment',
	'InvalidClause',
	'InvalidIdentifier',
	'InvalidOperand',
	'InvalidVariable',
	'MalformedIndex',
	'MatchedTwice',
	'MissingArrayFilter',
	'MixedOperators',
	'NestingDepth',
	'NotPlainData',
	'OperatorSegment',
	'PathConflict',
	'PipelineField',
	'PipelineStage',
	'PositionalCount',
	'PositionalInFilter',
	'RefusedPlan',
	'RenameTarget',
	'SparseArray',
	'TransformRefused',
	'UndefinedVariable',
	'UnknownOperator',
	'UnsafeKey',
	'UnusedArrayFilter'
];

/** What marks a `ClauseError`, the same in every copy of mongo-typed a program loads (a bundled one included). */
const CLAUSE_ERROR = Symbol.for('mongo-typed.ClauseError');

/** Whether `error` is a `ClauseError`, from this copy of mongo-typed or any other: it checks the brand, not the class. */
export function isClauseError(error: unknown): error is ClauseError {
	return typeof error === 'object' && error !== null && (error as Record<symbol, unknown>)[CLAUSE_ERROR] === true;
}

/** A clause refused while parsing or querying it. `detail` is the message, in MongoDB's wording where MongoDB refuses it too. */
export class ClauseError extends Error {
	readonly code: ClauseErrorCode;
	readonly detail: string;
	/** The dotted path of the key refused, `''` for the clause as a whole. */
	readonly path: string;

	constructor(code: ClauseErrorCode, path: string, detail: string) {
		super(detail);
		this.name = 'ClauseError';
		this.code = code;
		this.path = path;
		this.detail = detail;
		Object.defineProperty(this, CLAUSE_ERROR, { value: true });
	}
}
