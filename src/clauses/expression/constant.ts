import type { ExpressionNode } from './nodes.js';

import { isPlainObject } from '../shared/objects.js';
import { isBsonValue } from '../shared/values.js';
import { isUnsafeKey } from '../unsafe-keys.js';

/**
 * `value` as an expression that evaluates to it: a constant, or `{ $literal: value }` where a constant would read as
 * something else (a `$`-string as a path, a document key an expression document can't hold, a Map, a list or
 * document holding one).
 */
export function constantNode(value: unknown): ExpressionNode {
	return needsLiteral(value) ? { form: 'literal', kind: 'operator', op: '$literal', value } : { kind: 'value', value };
}

/**
 * The value `node` is when it is a constant: a value, `$literal`'s, or a list or document of constants; `undefined`
 * otherwise.
 */
export function constantOf(node: ExpressionNode): undefined | { value: unknown } {
	if (node.kind === 'value') return { value: node.value };
	if (node.kind === 'operator' && node.op === '$literal') return { value: node.value };

	if (node.kind === 'array') {
		const items = node.items.map(constantOf);

		return items.every(item => item !== undefined) ? { value: items.map(item => item!.value) } : undefined;
	}

	if (node.kind === 'document') {
		const value: Record<string, unknown> = {};

		for (const entry of node.entries) {
			const constant = constantOf(entry.value);

			if (!constant) return undefined;
			value[entry.key] = constant.value;
		}

		return { value };
	}

	return undefined;
}

function needsLiteral(value: unknown): boolean {
	if (typeof value === 'string') return value.startsWith('$');
	if (Array.isArray(value)) return value.some(needsLiteral);
	if (value instanceof Map) return true;
	if (!isPlainObject(value) || isBsonValue(value)) return false;

	return Object.entries(value).some(([key, item]) => key === '' || key.startsWith('$') || key.includes('.') || isUnsafeKey(key) || needsLiteral(item));
}
