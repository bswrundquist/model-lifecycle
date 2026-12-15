import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { authenticate, policy } from '../../server/workbench/auth'
import { options, type Context } from '../../server/workbench/core'

test('production startup rejects SQLite and cloud emulators before opening a store', () => {
  const env = process.env
  try {
    process.env = { NODE_ENV: 'production', WB_MODE: 'local' }
    assert.throws(options, /Local development cannot run/)
    process.env = { WB_MODE: 'local', WB_STORE: '{"kind":"cloud"}' }
    assert.throws(options, /Local development cannot run/)
    for (const key of ['FIRESTORE_EMULATOR_HOST', 'BIGQUERY_EMULATOR_HOST', 'STORAGE_EMULATOR_HOST']) {
      process.env = { WB_MODE: 'cloud', [key]: 'localhost:9999' }
      assert.throws(options, /real GCP services/)
    }
    process.env = { WB_MODE: 'cloud', WB_STORE: '{"kind":"sqlite"}' }
    assert.throws(options, /Firestore and BigQuery/)
    process.env = { WB_MODE: 'cloud', WB_STORE: '{"kind":"cloud"}' }
    assert.throws(options, /WB_AUTH_FILE/)
  } finally {
    process.env = env
  }
})

test('IAP accepts only a signed Cloud Run assertion with the registered subject and audience', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wb-iap-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const authFile = join(root, 'policy.json')
  const ctx = { mode: 'cloud', authFile } as Context
  const issuer = 'https://cloud.google.com/iap'
  const audience = '/projects/12345/locations/us-central1/services/lifecycle-api'
  const jwksUri = 'https://www.gstatic.com/iap/verify/public_key-jwk'
  const subject = 'accounts.google.com:1234'
  const config = {
    issuer, audience, jwksUri, origin: 'https://lifecycle-api-12345.us-central1.run.app',
    subjects: { [subject]: [] },
    grants: [{ subject, model: '*', environment: '*', role: 'administrator' }],
  }
  await writeFile(authFile, JSON.stringify({ ...config, jwksUri: 'https://other.invalid/keys' }))
  assert.throws(() => policy(ctx), /Google signing keys/)
  await writeFile(authFile, JSON.stringify(config))
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  const key = { ...await exportJWK(publicKey), kid: 'test' }
  const google = await generateKeyPair('RS256')
  const googleKey = { ...await exportJWK(google.publicKey), kid: 'desktop' }
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs')
      return Response.json({ keys: [googleKey] })
    assert.equal(String(url), jwksUri)
    return Response.json({ keys: [key] })
  })
  function sign(aud = audience, sub = subject, expires = '10m') {
    return new SignJWT({}).setIssuer(issuer).setSubject(sub).setAudience(aud).setIssuedAt()
      .setExpirationTime(expires).setProtectedHeader({ kid: 'test', alg: 'ES256' }).sign(privateKey)
  }
  const request = (headers: Record<string, string>) =>
    authenticate(ctx, { headers, url: '/api/wb/state', method: 'GET' } as IncomingMessage)
  const header = 'x-goog-iap-jwt-assertion'
  const token = await sign()
  await assert.rejects(request({ 'x-workbench-assertion': token, 'x-goog-authenticated-user-id': subject }), /assertion/)
  assert.equal((await request({ [header]: token })).id, subject)
  for (const invalid of [await sign(audience + '2'), await sign(audience, 'someone'), await sign(audience, subject, '1h')])
    await assert.rejects(request({ [header]: invalid }), /assertion/)
  await assert.rejects(request({ [header]: token, 'sec-fetch-site': 'cross-site' }), /Cross-site/)
  const transport = 'accounts.google.com:5678'
  await writeFile(authFile, JSON.stringify({ ...config, desktopClients: { [transport]: subject } }))
  const desktop = await sign(audience, transport)
  const user = (id: string, aud = '32555940559.apps.googleusercontent.com') =>
    new SignJWT({ email_verified: true }).setSubject(id).setIssuer('https://accounts.google.com')
      .setAudience(aud).setIssuedAt().setExpirationTime('1h')
      .setProtectedHeader({ kid: 'desktop', alg: 'RS256' }).sign(google.privateKey)
  const viaDesktop = (proof: string) => request({ [header]: desktop, 'x-workbench-desktop-user': proof })
  await assert.rejects(request({ [header]: desktop }), /assertion/)
  await assert.rejects(viaDesktop(await user('5678')), /assertion/)
  await assert.rejects(viaDesktop(await user('1234', 'wrong')), /assertion/)
  const proof = await user('1234')
  assert.deepEqual(await viaDesktop(proof), await request({ [header]: token }))
  await writeFile(authFile, JSON.stringify({ ...config, desktopClients: { [transport]: subject }, grants: [] }))
  await assert.rejects(viaDesktop(proof), /assertion/)
})
