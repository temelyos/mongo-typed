import temelyos from '@temelyos/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
	extends: [temelyos],
	ignorePatterns: ['**/dist/**', '**/scripts/**', 'oxlint.config.ts', 'test.ts'],
	options: { typeAware: true },
	overrides: [
		{
			// The operator tables are named as MongoDB's are, in capitals: EXPR_OPERATORS, FILTER_OPERATORS, STAGES; so is
			// MAX_DEPTH, a table of limits by grammar, and PARSE_REFUSAL_SEEDS, beside VALID_SEEDS and INVALID_SEEDS.
			files: ['src/clauses/operators/*.ts', 'src/clauses/shared/walk.ts', 'src/testing/refusals.ts'],
			rules: { '@temelyos/naming-convention': 'off' }
		},
		{
			// The recorders name the BSON classes and the driver's client as the driver does, and their inputs in lower case.
			files: ['test/mongod/*.ts', 'test/parity/record-parity.ts'],
			rules: { '@temelyos/naming-convention': 'off' }
		}
	]
});
