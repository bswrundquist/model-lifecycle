import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { cloud, desktop, origin } from '../../server/workbench/desktop'

test('desktop sessions isolate the cloud API and preserve sandboxed downloads', async (t) => {
  const calls: string[] = []
  const { server, launch } = desktop(
    async () => ({ client: 'client', user: 'person' }),
    async (input, init) => {
      calls.push(String(input))
      assert.equal(init?.redirect, 'manual')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('authorization'), 'Bearer client')
      assert.equal(headers.get('x-workbench-desktop-user'), 'person')
      assert.equal(headers.has('cookie'), false)
      assert.equal(headers.has('x-goog-iap-jwt-assertion'), false)
      if (String(input).includes('/artifact/'))
        return new Response('<html></html>', {
          headers: {
            'content-security-policy': 'sandbox',
            'content-type': 'text/html',
            'set-cookie': 'foreign=secret',
          },
        })
      if (String(input).includes('/history')) return Response.redirect('https://example.invalid/')
      return Response.json({ mode: 'cloud' })
    },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const port = address.port
  function call(path: string, headers: Record<string, string> = {}, body?: object) {
    return new Promise<{ status: number; cookie?: string; csp?: string }>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: body ? 'POST' : 'GET',
          headers: { host: new URL(origin).host, 'content-type': 'application/json', ...headers },
        },
        (res) => {
          res.resume()
          res.on('end', () =>
            resolve({
              status: res.statusCode!,
              cookie: res.headers['set-cookie']?.[0],
              csp: res.headers['content-security-policy']?.toString(),
            }),
          )
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  }
  const code = new URL(launch).hash.slice('#connect='.length)
  const auth = '/api/connect'
  const state = '/api/wb/state'
  assert.equal((await call(state)).status, 401)
  assert.equal((await call(auth, { origin }, { code: 'wrong' })).status, 401)
  const session = await call(auth, { origin }, { code })
  assert.match(session.cookie!, /HttpOnly; SameSite=Strict/)
  assert.equal((await call(auth, { origin }, { code })).status, 401)
  const cookie = session.cookie!.split(';')[0]
  assert.equal((await call(state, { cookie, host: 'example.invalid' })).status, 403)
  assert.equal((await call(state, { cookie, 'sec-fetch-site': 'same-site' })).status, 403)
  assert.equal((await call('/api/wb/command', { cookie }, {})).status, 403)
  assert.equal((await call('/api/wb/command', { cookie, origin: 'https://example.invalid' }, {})).status, 403)
  assert.equal((await call('/api/wb/bootstrap', { cookie, origin }, {})).status, 404)
  assert.equal((await call('//example.invalid/api/wb/state', { cookie })).status, 403)
  assert.equal(calls.length, 0)
  assert.equal(
    (await call(state, { cookie, authorization: 'spoof', 'x-goog-iap-jwt-assertion': 'fake' })).status,
    200,
  )
  assert.equal(calls[0], cloud + state)
  assert.equal((await call('/api/wb/preflight', { cookie, origin }, {})).status, 200)
  const result = await call('/api/wb/artifact/run-test/1', { cookie })
  assert.equal(result.cookie, undefined)
  assert.equal(result.csp, 'sandbox')
  assert.equal((await call('/api/wb/history', { cookie })).status, 401)
})
