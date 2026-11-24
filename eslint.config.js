// Minimal lint setup: recommended JS + TypeScript rules, nothing stylistic (Prettier handles style).
// The dashboard is plain browser JavaScript, so it gets browser globals instead of Node ones.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const browserGlobals = Object.fromEntries(
  ['window', 'document', 'location', 'history', 'localStorage', 'fetch', 'URLSearchParams', 'Node'].map((g) => [
    g,
    'readonly',
  ]),
);

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { ignores: ['node_modules', 'packages/sdk-python'] },
  { files: ['dashboard/**/*.js'], languageOptions: { globals: browserGlobals } },
);
