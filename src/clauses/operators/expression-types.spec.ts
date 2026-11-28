/* eslint-disable @typescript-eslint/no-unused-vars */
import type { Expr } from '../../expr.js';
import type { Assert, Equals } from '../../types.js';
import type { EXPR_OPERATORS } from './expression.js';

type ExprHoldsTable = Assert<Equals<Exclude<TableOperators, ExprOperators>, never>>;

type ExprOperators = OperatorKeys<Expr<object>>;

/** The operator keys of each object member of `Expr`'s union: arrays, dates and field refs have none of their own. */
type OperatorKeys<T> = T extends Date | readonly unknown[] | string ? never : T extends object ? keyof T & `$${string}` : never;

/** Every operator of `Expr` has a table entry, and every entry an `Expr` operator: adding one to either alone fails here. */
type TableHoldsExpr = Assert<Equals<Exclude<ExprOperators, TableOperators>, never>>;
type TableOperators = keyof typeof EXPR_OPERATORS;
