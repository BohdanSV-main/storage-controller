import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(globalIgnores(['src/generated/prisma/**']), {
  files: ['src/**/*.ts', 'packages/reservations/src/**/*.ts'],
  extends: [js.configs.recommended, tseslint.configs.recommended],
});
