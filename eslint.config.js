import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default [
  { ignores: ['dist/**', 'playwright-report/**', 'test-results/**', 'coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['client/**/*.ts', 'test/browser/**/*.js'],
    languageOptions: { globals: globals.browser }
  },
  {
    files: ['server/**/*.js', 'test/**/*.js', '*.config.js'],
    languageOptions: { globals: globals.node }
  },
  {
    files: ['client/pcm.js'],
    languageOptions: {
      globals: { AudioWorkletProcessor: 'readonly', sampleRate: 'readonly', registerProcessor: 'readonly' }
    }
  }
]
