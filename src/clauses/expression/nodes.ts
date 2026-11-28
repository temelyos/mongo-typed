import type { ArgKind, EXPR_OPERATORS, ExprOperatorName } from '../operators/expression.js';
import type { FieldPath } from '../path.js';

/** One argument of a named-argument operator, typed by its {@link ArgKind}. */
export type ArgNode<TKind extends ArgKind> =
	TKind extends 'exprs' ? ArrayExpressionNode
		: TKind extends 'expr' | 'exprList' | 'fieldName' | 'probabilities' ? ExpressionNode
			: TKind extends 'vars' ? VarsArgNode
				: TKind extends 'branches' ? BranchesArgNode
					: LiteralArgNode;

type ArgOf<TKind> = TKind extends ArgKind ? ArgNode<TKind> : never;

/** A list of expressions: an array literal, or a list argument such as `$zip`'s `inputs`. */
export interface ArrayExpressionNode {
	items: readonly ExpressionNode[],
	kind: 'array',
	raw?: readonly unknown[]
}

/** `$switch`'s branches, each `{ case, then }`. */
export interface BranchesArgNode {
	branches: readonly NamedArgsNode<{ case: 'expr', then: 'expr' }, 'case' | 'then'>[],
	kind: 'branches',
	raw?: readonly unknown[]
}

/** An embedded document of expressions: `{ total: '$amount' }`. */
export interface DocumentExpressionNode {
	entries: readonly { key: string, value: ExpressionNode }[],
	kind: 'document',
	raw?: object
}

/** Any aggregation expression, parsed. */
export type ExpressionNode = ArrayExpressionNode | DocumentExpressionNode | ExprOperatorNode | FieldRefNode | ValueNode | VariableNode;

type ExprNodeBySpec<TOperator, TSpec> =
	TSpec extends { args: infer TArgs, shape: 'named' } ? NamedOperatorNode<TOperator, TArgs, RequiredOf<TSpec, TArgs>>
		: TSpec extends { args: infer TArgs, shape: 'either' } ? ListOperatorNode<TOperator> | NamedOperatorNode<TOperator, TArgs, RequiredOf<TSpec, TArgs>>
			: TSpec extends { shape: 'args' | 'one' } ? ListOperatorNode<TOperator>
				: LiteralOperatorNode<TOperator>;

/** The node of operator `TOperator`, shaped by its entry in `EXPR_OPERATORS`. */
export type ExprNodeOf<TOperator extends ExprOperatorName> = ExprNodeBySpec<TOperator, typeof EXPR_OPERATORS[TOperator]>;

/** One node per operator of `EXPR_OPERATORS`. */
export type ExprOperatorNode = { [K in ExprOperatorName]: ExprNodeOf<K> }[ExprOperatorName];

/** `'$path'`: a field of the current document. */
export interface FieldRefNode {
	kind: 'fieldRef',
	path: FieldPath,
	raw: string
}

/** An operator taking a list: `list` when given as an array, `single` when given one expression. */
interface ListOperatorNode<TOperator> {
	args: readonly ExpressionNode[],
	form: 'list' | 'single',
	kind: 'operator',
	op: TOperator,
	raw?: object
}

/** A named-argument operator's argument that isn't evaluated, such as `$function`'s `body` or `$sortArray`'s `sortBy`. */
export interface LiteralArgNode {
	kind: 'literal',
	value: unknown
}

interface LiteralOperatorNode<TOperator> {
	form: 'literal',
	kind: 'operator',
	op: TOperator,
	raw?: object,
	value: unknown
}

/** Named arguments, in the order given; `TRequired` are those mongod refuses the operator without. */
export interface NamedArgsNode<TArgs, TRequired extends keyof TArgs = never> {
	args: { readonly [K in Exclude<keyof TArgs, TRequired>]?: ArgOf<TArgs[K]> } & { readonly [K in TRequired]: ArgOf<TArgs[K]> },
	raw?: object
}

interface NamedOperatorNode<TOperator, TArgs, TRequired extends keyof TArgs> extends NamedArgsNode<TArgs, TRequired> {
	form: 'named',
	kind: 'operator',
	op: TOperator
}

type RequiredOf<TSpec, TArgs> = TSpec extends { required: readonly (infer TName)[] } ? TName & keyof TArgs : never;

/** A constant: a number, a string not starting with `$`, a boolean, `null`, a `Date`, a BSON value. */
export interface ValueNode {
	kind: 'value',
	value: unknown
}

/** `'$$name.path'`: a variable, system (`ROOT`, `NOW`, ...) or bound by `$let`, `$map`, `$filter` or `$reduce`. */
export interface VariableNode {
	kind: 'variable',
	name: string,
	path?: FieldPath,
	raw: string
}

/** `$let`'s variables, in the order given. */
export interface VarsArgNode {
	kind: 'vars',
	raw?: object,
	vars: readonly { name: string, value: ExpressionNode }[]
}
