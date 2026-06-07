import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import prettier from 'eslint-config-prettier';

export default [
  {
    ignores: ['node_modules', 'dist', '.turbo', '.next', 'build', 'coverage']
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2020,
        sourceType: 'module',
        ecmaFeatures: {
          jsx: true
        }
      },
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly'
      }
    },
    plugins: {
      '@typescript-eslint': tsPlugin
    },
    rules: {
      ...js.configs.recommended.rules,
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-console': ['warn', { allow: ['warn', 'error'] }]
    }
  },
  {
    files: ['apps/ingestion-api/**/*.ts', 'apps/ingestion-api/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['collector-claude-web', 'collector-chatgpt-web', 'collector-chatgpt-scrape'],
              message: 'Extension-only collectors cannot be imported into server packages. These are designed for browser extension runtime only.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['packages/adapters/**/*.ts', 'packages/adapters/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['collector-claude-web', 'collector-chatgpt-web', 'collector-chatgpt-scrape'],
              message: 'Extension-only collectors cannot be imported into adapter packages. Adapters are server-side only.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['packages/(adapter-core|db|hmac|secret-guard|poll-governor|auth|crypto)/**/*.ts', 'packages/(adapter-core|db|hmac|secret-guard|poll-governor|auth|crypto)/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['collector-claude-web', 'collector-chatgpt-web', 'collector-chatgpt-scrape'],
              message: 'Extension-only collectors cannot be imported into core packages. Core packages must remain runtime-agnostic.'
            }
          ]
        }
      ]
    }
  },
  prettier
];
