import type { ExpressionNode } from './nodes.js';

import { isPlainObject } from '../shared/objects.js';
import { isBsonValue } from '../shared/values.js';

/**
 * `value` as an expression that evaluates to it: a constant, or `{ $literal: value }` where a constant would read as
 * something else (a `$`-string as a path, an object as a document or operator, an array holding either).
 */
export function constantNode(value: unknown): ExpressionNode {
	return needsLiteral(value) ? { form: 'literal', kind: 'operator', op: '$literal', value } : { kind: 'value', value };
}

/** The value `node` is when it is a constant: a value, `$literal`'s, or a list of constants; `undefined` otherwise. */
export function constantOf(node: ExpressionNode): undefined | { value: unknown } {
	if (node.kind === 'value') return { value: node.value };
	if (node.kind === 'operator' && node.op === '$literal') return { value: node.value };

	if (node.kind === 'array') {
		const items = node.items.map(constantOf);

		return items.every(item => item !== undefined) ? { value: items.map(item => item!.value) } : undefined;
	}

	return undefined;
}

function needsLiteral(value: unknown): boolean {
	if (typeof value === 'string') return value.startsWith('$');
	if (Array.isArray(value)) return value.some(needsLiteral);
	if (value instanceof Map) return true;

	return isPlainObject(value) && !isBsonValue(value);
}
