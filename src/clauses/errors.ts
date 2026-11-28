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
	| 'PositionalInFilter'
	| 'RenameTarget'
	| 'SparseArray'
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
	'PositionalInFilter',
	'RenameTarget',
	'SparseArray',
	'UndefinedVariable',
	'UnknownOperator',
	'UnsafeKey',
	'UnusedArrayFilter'
];

export function isClauseError(error: unknown): error is ClauseError {
	return error instanceof ClauseError;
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
	}
}
