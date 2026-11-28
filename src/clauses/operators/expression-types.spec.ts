/* eslint-disable @typescript-eslint/no-unused-vars */
import type { Expr } from '../../expr.js';
import type { Assert, Equals } from '../../types.js';
import type { EXPR_OPERATORS } from './expression.js';

/**
 * The argument keys of an operand's objects of named arguments: none of a string, an array, a date, an expression's `$` keys, or
 * a literal document's index signature.
 */
type ArgKeys<T> = T extends Date | readonly unknown[] | string ? never : T extends object ? Exclude<NamedKeys<T>, `$${string}`> : never;

/** Each named operator whose `Expr` argument keys differ from its table entry's, both ways. */
type ArgKeysDiffer = { [K in NamedOperators]: Equals<ArgKeys<ExprOperand<K>>, TableArgKeys<K>> extends true ? never : K }[NamedOperators];

/** For each named operator, `Expr`'s arguments are the table's: adding or renaming one in either alone fails here. */
type ArgKeysTied = Assert<Equals<ArgKeysDiffer, never>>;

type ExprHoldsTable = Assert<Equals<Exclude<TableOperators, ExprOperators>, never>>;
/** The operand `Expr` gives operator `K`: each member of its union that names `K`. */
type ExprOperand<K extends string> = Expr<object> extends infer TMember ? TMember extends Record<K, infer TOperand> ? TOperand : never : never;

type ExprOperators = OperatorKeys<Expr<object>>;

type NamedKeys<T> = { [K in keyof T]-?: string extends K ? never : K }[keyof T];

type NamedOperators = { [K in TableOperators]: typeof EXPR_OPERATORS[K] extends { shape: 'either' | 'named' } ? K : never }[TableOperators];

/** The operator keys of each object member of `Expr`'s union: arrays, dates and field refs have none of their own. */
type OperatorKeys<T> = T extends Date | readonly unknown[] | string ? never : T extends object ? keyof T & `$${string}` : never;

/** The keys a named operator's arguments take by the table. */
type TableArgKeys<K extends NamedOperators> = keyof (typeof EXPR_OPERATORS[K] & { args: object })['args'];

/** Every operator of `Expr` has a table entry, and every entry an `Expr` operator: adding one to either alone fails here. */
type TableHoldsExpr = Assert<Equals<Exclude<ExprOperators, TableOperators>, never>>;

type TableOperators = keyof typeof EXPR_OPERATORS;
