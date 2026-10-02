// Minimal lint setup: recommended JS + TypeScript rules, nothing stylistic (Prettier handles style).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(js.configs.recommended, ...tseslint.configs.recommended, {
  ignores: ['node_modules', 'packages/sdk-python'],
});
