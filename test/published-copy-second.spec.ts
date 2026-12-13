/** This build beside a published copy that loads after it: 3.4.2 takes the store it finds. */
import { describe } from 'node:test';

import { copyCases } from './published-copy-cases.js';

const source = await import('../src/clauses/index.js');
const published = await import('mongo-typed-3.4.2/clauses') as unknown as typeof import('../src/clauses/index.js');

describe('a published copy loaded second', () => {
	copyCases(published, source, 'its trees through this build');
	copyCases(source, published, 'this build\'s trees through it');
});
