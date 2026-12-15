import { defineConfig } from '@playwright/test'
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Generate an independent workspace in the runner, then inherit it in the browser worker.
// The test deliberately interrupts *synthetic* publications. Never honor WB_ROOT here.
if (!process.env.TEST_WORKER_INDEX) {
  process.env.WB_BROWSER_TMP = realpathSync(mkdtempSync(join(tmpdir(), 'wb-browser-')))
}
const root = process.env.WB_BROWSER_TMP!
const port = process.env.WB_BROWSER_PORT || '4388'
const url = 'http://127.0.0.1:' + port
const app = resolve(import.meta.dirname, '../..')
export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: '**/*.e2e.ts',
  outputDir: join(app, 'test-results', 'workbench-' + port),
  timeout: 600_000,
  retries: 0,
  workers: 1,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  use: {
    baseURL: url,
    viewport: { width: 1280, height: 800 },
    permissions: ['clipboard-write', 'clipboard-read'],
    channel: process.env.PLAYWRIGHT_CHANNEL ?? (existsSync('/Applications/Google Chrome.app') ? 'chrome' : undefined),
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
  },
  webServer: {
    command: 'npm run wb:sandbox',
    cwd: app,
    env: { WB_ROOT: root, WB_EMPTY: '1', WB_PAUSE_WORKER: '', WB_AUTH_FILE: '', PORT: port },
    url: url + '/readyz',
    reuseExistingServer: false,
    timeout: 60_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
  },
})
