// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The example of a server names the package as a program that uses it does
  resolve: {
    alias: {
      '@sakuzu/tsuzuri-client': fileURLToPath(new URL('src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Some tests go through many seeds, and a slow machine of the CI needs over 5 seconds
    testTimeout: 30_000,
  },
});
