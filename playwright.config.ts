import { defineConfig } from '@playwright/test'

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.ML_PLAYWRIGHT_DB ??= join(
  mkdtempSync(join(tmpdir(), 'model-lifecycle-browser-')),
  'workspace.sqlite',
)
process.env.ML_WORKSPACE_DB = process.env.ML_PLAYWRIGHT_DB

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  timeout: 60000,
  expect: { timeout: 8000 },
  fullyParallel: true,
  workers: 3,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    viewport: { width: 1440, height: 980 },
    channel: process.env.PLAYWRIGHT_CHANNEL,
    permissions: ['clipboard-read', 'clipboard-write'],
  },
  webServer: {
    command: 'npm run classic:preview -- --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
  },
})
