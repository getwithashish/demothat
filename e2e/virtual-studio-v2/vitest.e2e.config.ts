import { defineConfig } from 'vitest/config'
import path from 'node:path'

const repoRoot = path.resolve(__dirname, '../..')

export default defineConfig({
  root: repoRoot,
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    environment: 'node',
    globals: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    include: ['e2e/virtual-studio-v2/**/*.test.ts', 'e2e/virtual-studio-v2/**/*.test.tsx'],
    server: {
      deps: {
        inline: ['electron-store'],
      },
    },
  },
  resolve: {
    alias: {
      'electron-log/main': path.resolve(repoRoot, 'electron/test/stubs/electron-log-main.ts'),
      'electron-log/renderer': path.resolve(repoRoot, 'electron/test/stubs/electron-log-main.ts'),
      'electron-log': path.resolve(repoRoot, 'electron/test/stubs/electron-log-main.ts'),
      electron: path.resolve(__dirname, 'harness/e2e-electron-stub.ts'),
    },
  },
})
