/** Active content test against the same registered-object handler as corporate mode. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chromium } from '@playwright/test'
import { server } from '../../server/workbench/api'
import { createStore } from '../../server/catalog'
import type { Context } from '../../server/workbench/core'
const root = await realpath(await mkdtemp(join(tmpdir(), 'viewer-')))
const ctx: Context = {
  root,
  healthpipe: resolve('../vertex-ai-pipelines'),
  mode: 'local',
  catalog: { project: 'test', queryProject: 'test', dataset: 'test', location: 'local' },
  store: createStore({ kind: 'sqlite', path: join(root, 'viewer.sqlite') }),
}
const api = server(ctx)
const browser = await chromium.launch({
  channel:
    process.env.PLAYWRIGHT_CHANNEL ?? (existsSync('/Applications/Google Chrome.app') ? 'chrome' : undefined),
})
try {
  const path = 'active.html',
    uri = join(root, path)
  const body = Buffer.from(
    '<html><head><meta http-equiv="refresh" content="0;url=/escape"></head><body><p>Fixture card</p><script>parent.localStorage.setItem("secret","changed");fetch("/api/wb/command",{method:"POST"})</script><a target="_top" href="/escape">link</a><form action="/api/wb/command"><input autofocus onfocus="this.form.submit()"></form><img src="/probe" onerror="parent.postMessage(document.cookie,\"*\")"><iframe src="/api/wb/state"></iframe></body></html>',
  )
  const sha = createHash('sha256').update(body).digest('hex')
  const card = {
    kind: 'card',
    path,
    uri,
    generation: sha,
    sha256: sha,
    size: body.length,
    contentType: 'text/html',
  }
  await writeFile(uri, body)
  const scope = { model: 'fixture', environment: 'test' }
  const run = {
    ...scope,
    id: 'fixture',
    resolved: { archiveUri: root },
    receipt: { card, artifacts: [card] },
    card: 'verified',
  }
  await ctx.store.transaction((tx) => tx.put('run', 'fixture', run, scope))
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const address = api.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const page = await browser.newPage()
  const traffic: string[] = []
  page.on('request', (r) => traffic.push(r.url()))
  await page.goto(origin + '/healthz')
  await page.evaluate(() => {
    localStorage.setItem('secret', 'untouched')
    document.cookie = 'fixture=private'
  })
  await page.setContent('<iframe title="Card" sandbox="" src="/api/wb/artifact/fixture/0"></iframe>')
  const frame = page.frameLocator('iframe')
  await frame.getByText('Fixture card').waitFor()
  assert.equal(await frame.locator('script,form,iframe,meta[http-equiv],a[href],img[src]').count(), 0)
  const child = page.frames()[1]
  assert.equal(
    await child.evaluate(() => {
      try {
        return parent.localStorage.getItem('secret')
      } catch (e) {
        return (e as Error).name
      }
    }),
    'SecurityError',
  )
  assert.equal(
    await child.evaluate(() => {
      try {
        return document.cookie
      } catch (e) {
        return (e as Error).name
      }
    }),
    'SecurityError',
  )
  assert.equal(await page.evaluate(() => localStorage.getItem('secret')), 'untouched')
  assert.ok(
    traffic.every((u) => u === origin + '/healthz' || u === origin + '/api/wb/artifact/fixture/0'),
    JSON.stringify(traffic),
  )
  assert.equal((await ctx.store.list('command')).length, 0)
  assert.equal((await ctx.store.list('audit')).length, 1)
  console.log('Isolated active-content fixture passed', browser.version(), traffic.length, 'requests')
} finally {
  await browser.close()
  await new Promise<void>((done) => api.close(() => done()))
  await ctx.store.close()
  await rm(root, { recursive: true, force: true })
}
