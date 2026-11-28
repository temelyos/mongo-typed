import { ClauseError } from '../errors.js';

/**
 * Refuses a `$regex` pattern whose groups or classes don't close, in mongod's (PCRE2's) words. Only that structure is
 * checked: PCRE2 takes patterns JavaScript doesn't (`(?i)`, possessive quantifiers), so compiling one here would
 * refuse what mongod takes.
 */
export function assertPattern(pattern: string, at: string): void {
	let depth = 0;
	let isInClass = false;

	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];

		if (char === '\\') {
			index++;
		} else if (isInClass) {
			if (char === ']') isInClass = false;
		} else if (char === '[') {
			isInClass = true;
			// A `]` first in a class, or after `^`, is a member of it.
			if (pattern[index + 1] === '^') index++;
			if (pattern[index + 1] === ']') index++;
		} else if (char === '(') {
			depth++;
		} else if (char === ')') {
			if (depth === 0) throw new ClauseError('InvalidOperand', at, 'Regular expression is invalid: unmatched closing parenthesis');
			depth--;
		}
	}

	if (isInClass) throw new ClauseError('InvalidOperand', at, 'Regular expression is invalid: missing terminating ] for character class');
	if (depth > 0) throw new ClauseError('InvalidOperand', at, 'Regular expression is invalid: missing closing parenthesis');
}
