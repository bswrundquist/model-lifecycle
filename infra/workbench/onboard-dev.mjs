// Passed to the already built image by onboard-dev.sh. No credentials in job arguments.
import { mkdir } from 'node:fs/promises'
import { GoogleAuth } from 'google-auth-library'
import { createStore } from './server/catalog/index.ts'
import { policy, verifyAssertion } from './server/workbench/auth.ts'
import { options } from './server/workbench/core.ts'
import { reviewConfig } from './server/workbench/config.ts'
import { preflight } from './server/workbench/preflight.ts'
import { state } from './server/workbench/dashboard.ts'
import assert from 'node:assert/strict'

assert.ok(process.env.CLOUD_RUN_JOB)
const opts = options()
assert.equal(opts.mode, 'cloud')
const input = JSON.parse(process.env.WB_DEV_IMPORT)
assert.deepEqual(input.profiles.map(p => [p.id, p.settings.project]), [['dev', 'ml-lifecycle-dev']])
assert.ok(input.datasets.every(d => d.environment === 'dev' && d.sensitivity === 'synthetic' &&
  d.inputManifest.startsWith('gs://ml-lifecycle-dev-wb-synthetic/approved/synthetic/dev/')))
await mkdir(opts.root, {recursive:true, mode:0o700})
const ctx = {...opts, store:createStore(opts.config)}
try {
  const auth = policy(ctx)
  assert.equal(auth.issuer, 'https://accounts.google.com')
  assert.equal(auth.audience, auth.origin + '/bootstrap-dev')
  const client = await new GoogleAuth().getIdTokenClient(auth.audience)
  const actor = await verifyAssertion(ctx, await client.idTokenProvider.fetchIdToken(auth.audience))
  const before = await state(ctx,actor)
  assert.equal(before.catalog.project, 'foundation-main-42jk')
  const preview = await reviewConfig(ctx,actor,input)
  console.log(JSON.stringify({preview}))
  assert.deepEqual(preview.unresolved,[])
  if (process.env.WB_COMMIT) {
    if (preview.changes.length) {
      assert.equal(before.models.length + before.profiles.length + before.runs.length + before.pipelines.length, 0)
      assert.equal(preview.hash,process.env.WB_COMMIT)
      await reviewConfig(ctx,actor,input,preview.hash)
    }
    const current = await state(ctx,actor)
    console.log(JSON.stringify({catalog:current.catalog, models:current.models.map(m=>m.id), sync:current.sync}))
    let ready = true
    for (const entry of input.models) {
      const review = await preflight(ctx,actor,{model:entry.id,environment:'dev'})
      console.log(JSON.stringify({model:entry.id,checks:review.checks,ready:review.ready}))
      ready &&= review.ready
    }
    if (!ready) process.exitCode = 1
  }
} finally {
  await ctx.store.close()
}
