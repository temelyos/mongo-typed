/**
 * The update operators of MongoDB 8.0 (`MONGODB_VERSION`)
 * (https://www.mongodb.com/docs/v8.0/reference/operator/update/), with what each does to the path it names:
 * - `createsPath`: writes the path where it is missing (a `$rename` its target);
 * - `stores`: what it leaves there: the value given, one computed from it and what was there, elements added to a
 *   list, or nothing (it removes);
 * - `isArrayOnly`: applies only to a list.
 *
 * The positional forms `$`, `$[]` and `$[<identifier>]` and the `$push` modifiers `$each`, `$position`, `$slice` and
 * `$sort` are documented beside them: they are path segments and modifiers, read by the parser, not operators of a
 * statement.
 */

export interface UpdateOperatorSpec {
	createsPath: boolean,
	isArrayOnly?: true,
	stores: 'added' | 'computed' | 'given' | 'moved' | 'nothing'
}

// eslint-disable-next-line @temelyos/naming-convention -- Named as MongoDB's operator tables are, beside UNSAFE_KEYS and UPDATE_STAGES.
export const UPDATE_OPERATORS = {
	$addToSet: { createsPath: true, isArrayOnly: true, stores: 'added' },
	$bit: { createsPath: true, stores: 'computed' },
	$currentDate: { createsPath: true, stores: 'computed' },
	$inc: { createsPath: true, stores: 'computed' },
	$max: { createsPath: true, stores: 'given' },
	$min: { createsPath: true, stores: 'given' },
	$mul: { createsPath: true, stores: 'computed' },
	$pop: { createsPath: false, isArrayOnly: true, stores: 'nothing' },
	$pull: { createsPath: false, isArrayOnly: true, stores: 'nothing' },
	$pullAll: { createsPath: false, isArrayOnly: true, stores: 'nothing' },
	$push: { createsPath: true, isArrayOnly: true, stores: 'added' },
	$rename: { createsPath: true, stores: 'moved' },
	$set: { createsPath: true, stores: 'given' },
	$setOnInsert: { createsPath: true, stores: 'given' },
	$unset: { createsPath: false, stores: 'nothing' }
} as const satisfies Record<`$${string}`, UpdateOperatorSpec>;

/** The `$push` modifiers; `$addToSet` takes `$each` alone. */
export const PUSH_MODIFIERS = ['$each', '$position', '$slice', '$sort'] as const;

export type UpdateOperatorName = keyof typeof UPDATE_OPERATORS;

export function isUpdateOperator(key: string): key is UpdateOperatorName {
	return Object.hasOwn(UPDATE_OPERATORS, key);
}
