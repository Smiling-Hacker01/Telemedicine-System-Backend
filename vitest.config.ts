import { defineConfig } from 'vitest/config';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';

// Load .env.test into the worker environment BEFORE any module is imported.
// Without this, importing @prisma/client first makes Prisma auto-load `.env`
// (the dev database), and dotenv in environment.ts will not override it.
const testEnv = dotenv.parse(fs.readFileSync(path.resolve(__dirname, '.env.test')));

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    env: { ...testEnv, NODE_ENV: 'test' },
    include: ['tests/**/*.test.ts', 'src/**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/**',
        'dist/**',
        'tests/**',
        'prisma/**',
        'prisma.config.ts',
        'vitest.config.ts',
        'eslint.config.mjs',
        '.github/**',
        'scripts/**',
        'src/server.ts',
        'src/shared/types/**',
      ],
      thresholds: {
        lines: 75,
        functions: 70,
        branches: 65,
        statements: 75,
      },
    },
    testTimeout: 20000,
    // beforeAll builds the whole Fastify app (plugins, swagger, schemas); give it
    // headroom on loaded CI runners.
    hookTimeout: 30000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
