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
	readonly items: readonly ExpressionNode[],
	readonly kind: 'array'
}

/** `$switch`'s branches, each `{ case, then }`. */
export interface BranchesArgNode {
	readonly branches: readonly NamedArgsNode<{ case: 'expr', then: 'expr' }, 'case' | 'then'>[],
	readonly kind: 'branches'
}

/** An embedded document of expressions: `{ total: '$amount' }`. */
export interface DocumentExpressionNode {
	readonly entries: readonly { key: string, value: ExpressionNode }[],
	readonly kind: 'document'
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
	readonly kind: 'fieldRef',
	readonly path: FieldPath,
	readonly raw: string
}

/** An operator taking a list: `list` when given as an array, `single` when given one expression. */
interface ListOperatorNode<TOperator> {
	readonly args: readonly ExpressionNode[],
	readonly form: 'list' | 'single',
	readonly kind: 'operator',
	readonly op: TOperator
}

/** A named-argument operator's argument that isn't evaluated, such as `$function`'s `body` or `$sortArray`'s `sortBy`. */
export interface LiteralArgNode {
	readonly kind: 'literal',
	readonly value: unknown
}

interface LiteralOperatorNode<TOperator> {
	readonly form: 'literal',
	readonly kind: 'operator',
	readonly op: TOperator,
	readonly value: unknown
}

/** Named arguments, in the order given; `TRequired` are those mongod refuses the operator without. */
export interface NamedArgsNode<TArgs, TRequired extends keyof TArgs = never> {
	readonly args: { readonly [K in Exclude<keyof TArgs, TRequired>]?: ArgOf<TArgs[K]> } & { readonly [K in TRequired]: ArgOf<TArgs[K]> }
}

interface NamedOperatorNode<TOperator, TArgs, TRequired extends keyof TArgs> extends NamedArgsNode<TArgs, TRequired> {
	readonly form: 'named',
	readonly kind: 'operator',
	readonly op: TOperator
}

type RequiredOf<TSpec, TArgs> = TSpec extends { required: readonly (infer TName)[] } ? TName & keyof TArgs : never;

/** A constant: a number, a string not starting with `$`, a boolean, `null`, a `Date`, a BSON value. */
export interface ValueNode {
	readonly kind: 'value',
	readonly value: unknown
}

/** `'$$name.path'`: a variable, system (`ROOT`, `NOW`, ...) or bound by `$let`, `$map`, `$filter` or `$reduce`. */
export interface VariableNode {
	readonly kind: 'variable',
	readonly name: string,
	readonly path?: FieldPath,
	readonly raw: string
}

/** `$let`'s variables, in the order given. */
export interface VarsArgNode {
	readonly kind: 'vars',
	readonly vars: readonly { name: string, value: ExpressionNode }[]
}
