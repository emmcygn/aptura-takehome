import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/cdk.out/**',
      '**/playwright-report/**',
      '**/test-results/**',
      '**/.turbo/**',
      '.claude/**',
      '.superpowers/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Only @aptura/config reads the environment; everything else gets an `Env`.
    ignores: [
      'packages/config/**',
      // Reads CDK_DEFAULT_ACCOUNT, which the CDK command line sets.
      'infra/lib/config.ts',
      // The opt-in `pnpm test:aws` run is configured by its own variables.
      'packages/ports/src/test-env.ts',
      'packages/ports/scripts/test-aws.mjs',
      // Dev-server ports and the proxy target come from the shell (see README).
      'apps/expert/vite.config.ts',
      'apps/ops/vite.config.ts',
      // Prints which database `pnpm db:reset` would use.
      'scripts/db-url.mjs',
    ],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: 'Use loadEnv() from @aptura/config.' },
      ],
      'no-restricted-imports': [
        'error',
        ...['process', 'node:process'].map((name) => ({
          name,
          importNames: ['env', 'default'],
          message: 'Use loadEnv() from @aptura/config.',
        })),
      ],
    },
  },
  {
    files: ['packages/ui/**', 'apps/expert/**', 'apps/ops/**'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
);
