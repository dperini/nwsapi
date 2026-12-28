import js from '@eslint/js'
import globals from 'globals'
import { mtsParser, nwsapiPlugin } from './scripts/eslint/plugin.mts'

const sharedRules = {
  ...js.configs.recommended.rules,
  'no-unused-vars': [
    'error',
    { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
  ],
  'nwsapi/no-missing-relative-path': 'error',
  'nwsapi/no-powershell-expand-archive': 'error',
  'nwsapi/no-short-powershell-timeout': 'error',
  'nwsapi/no-project-npmrc-as-globalconfig': 'error',
  'nwsapi/no-overlapping-quantified-regex': 'error',
}

export default [
  {
    ignores: [
      '.cache/**',
      'node_modules/**',
      'upstream/**',
      'bench/browser/engines/**',
      'test/jsvm/**',
      'test/slick/**',
      'test/w3c/**',
      'test/css3-*/**',
      'test/html5/**',
      'test/jquery/**',
      'test/prototype/**',
      'test/quirks/**',
      'test/scope/**',
      'test/scotch/**',
      'test/xml/**',
      'test/W3C-Selector-tests/**',
    ],
  },
  {
    files: ['src/nwsapi.js'],
    languageOptions: {
      ecmaVersion: 2015,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        ...globals.amd,
        ...globals.commonjs,
      },
    },
    plugins: { nwsapi: nwsapiPlugin },
    rules: {
      ...js.configs.recommended.rules,
      'no-cond-assign': ['error', 'except-parens'],
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Preserve callback parameters and intentionally ignored parse failures.
      // initEnv registers environment hooks through its initializer side effect.
      'no-unused-vars': [
        'error',
        {
          args: 'none',
          caughtErrors: 'none',
          varsIgnorePattern: '^initEnv$',
        },
      ],
      'nwsapi/no-overlapping-quantified-regex': 'error',
    },
  },
  {
    files: ['src/modules/*.js'],
    languageOptions: {
      ecmaVersion: 2015,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        NW: 'readonly',
      },
    },
    plugins: { nwsapi: nwsapiPlugin },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
      'nwsapi/no-overlapping-quantified-regex': 'error',
    },
  },
  {
    files: ['scripts/**/*.{mjs,cjs}', 'test/{integration,release}/**/*.mjs', 'bench/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    plugins: { nwsapi: nwsapiPlugin },
    rules: sharedRules,
  },
  {
    files: ['scripts/**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: globals.node,
    },
  },
  {
    files: ['scripts/**/*.mts', 'test/unit/**/*.mts'],
    languageOptions: {
      parser: mtsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    plugins: { nwsapi: nwsapiPlugin },
    rules: {
      ...sharedRules,
      // tsgo --noEmit enforces noUnusedLocals, noUnusedParameters, and type-aware symbol resolution.
      'no-undef': 'off',
      'no-unused-vars': 'off',
    },
  },
  {
    files: ['scripts/**/*.{mjs,cjs,mts}'],
    plugins: { nwsapi: nwsapiPlugin },
    rules: {
      'nwsapi/no-crlf-unsafe-split': 'error',
    },
  },
  {
    files: ['test/integration/**/*.{mjs,mts}'],
    plugins: { nwsapi: nwsapiPlugin },
    rules: {
      'nwsapi/require-test-source-env': 'error',
    },
  },
]
