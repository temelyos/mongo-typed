import type { ArgKind, EXPR_OPERATORS, ExprOperatorName } from '../operators/expression.js';
import type { FieldPath } from '../path.js';

/** One argument of a named-argument operator, typed by its {@link ArgKind}. */
export type ArgNode<TKind extends ArgKind> =
	TKind extends 'expr' ? ExpressionNode
		: TKind extends 'exprs' ? ArrayExpressionNode
			: TKind extends 'literal' ? LiteralArgNode
				: TKind extends 'vars' ? VarsArgNode
					: BranchesArgNode;

/** A list of expressions: an array literal, or a list argument such as `$function`'s `args`. */
export interface ArrayExpressionNode {
	items: readonly ExpressionNode[],
	kind: 'array',
	raw?: readonly unknown[]
}

/** `$switch`'s branches, each `{ case, then }`. */
export interface BranchesArgNode {
	branches: readonly NamedArgsNode<{ case: 'expr', then: 'expr' }>[],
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
	TSpec extends { args: infer TArgs, shape: 'named' } ? NamedOperatorNode<TOperator, TArgs>
		: TSpec extends { args: infer TArgs, shape: 'either' } ? ListOperatorNode<TOperator> | NamedOperatorNode<TOperator, TArgs>
			: TSpec extends { shape: 'args' } ? ListOperatorNode<TOperator>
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

/** Named arguments, in the order given. */
export interface NamedArgsNode<TArgs> {
	args: { readonly [K in keyof TArgs]?: TArgs[K] extends ArgKind ? ArgNode<TArgs[K]> : never },
	raw?: object
}

interface NamedOperatorNode<TOperator, TArgs> extends NamedArgsNode<TArgs> {
	form: 'named',
	kind: 'operator',
	op: TOperator
}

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
