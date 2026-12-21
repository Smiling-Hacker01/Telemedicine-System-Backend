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
    setupFiles: ['tests/setup/job-queue.ts'],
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
        'src/worker.ts',
        'src/shared/types/**',
      ],
      thresholds: {
        // Plan Section 6 quality bar (raised in Phase 8).
        lines: 85,
        functions: 85,
        branches: 80,
        statements: 85,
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
