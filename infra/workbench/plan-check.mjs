// Validate example plan outputs using the exact application contracts.
import assert from 'node:assert/strict'
import {checkAlerts} from './check-alerts.mjs'
import {readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createStore} from '../../server/catalog/index.ts'
import {configuration,reviewConfig} from '../../server/workbench/config.ts'
import {policy,principal} from '../../server/workbench/auth.ts'

const directory = process.argv[2]
const plan = name => JSON.parse(readFileSync(join(directory,name+'.json'),'utf8'))
const attach = plan('attach')
const provision = plan('provision')
assert.equal(attach.resource_changes?.length ?? 0, 0, 'attach cannot change resource ownership')
for (const key of ['configuration','store','deployment_policy']) {
  assert.deepEqual(attach.planned_values.outputs[key].value,provision.planned_values.outputs[key].value)
}
const changes = provision.resource_changes
const count = kind => changes.filter(r=>r.type===kind).length
const pulls = name => changes.filter(r=>r.address.startsWith('google_artifact_registry_repository_iam_member.'+name+'['))
const customPulls=pulls('vertex_custom_code_pull')
assert.ok(customPulls.length>0)
assert.deepEqual(customPulls.map(r=>r.index).sort(),pulls('vertex_pull').map(r=>r.index).sort())
for(const pull of customPulls) {
  assert.equal(pull.change.after.role,'roles/artifactregistry.reader')
  assert.equal(pull.change.after.repository, pulls('vertex_pull')[0].change.after.repository)
}
const monitoring=await checkAlerts(plan,changes)
assert.equal(count('google_firestore_database'),1)
assert.equal(count('google_bigquery_dataset'),1)
assert.equal(count('google_cloud_run_v2_worker_pool'),1)
assert.equal(count('google_cloud_run_v2_service'),1)
const worker = changes.find(row=>row.type==='google_cloud_run_v2_worker_pool').change.after.template[0].containers[0]
assert.deepEqual(worker.args,['npm','run','wb:worker'])
const port = Number(/PORT=(\d+)/.exec(readFileSync('Dockerfile','utf8'))[1])
for(const probe of ['startup_probe','liveness_probe'])assert.equal(worker[probe][0].http_get[0].port,port)
assert.equal(count('google_storage_bucket'),12)
const mutable=changes.filter(row=>row.address.startsWith('google_storage_bucket_iam_member.active_writes'))
assert.equal(mutable.length,6)
for(const row of mutable){
  const condition=row.change.after.condition[0].expression
  assert.ok(condition.includes('state.json') && condition.includes('inventory.json') && condition.includes('/pipelines/'))
  assert.ok(!condition.includes('/bundle/') && !condition.includes('/config/'))
}
for(const r of changes) {
  assert.deepEqual(r.change.actions,['create'])
  const after=r.change.after
  if(r.type==='google_storage_bucket') {
    assert.ok(after.uniform_bucket_level_access && after.versioning[0].enabled && !after.force_destroy)
    assert.equal(after.public_access_prevention,'enforced')
  }
  if (r.type.includes('_iam_')) {
    assert.ok(!['allUsers','allAuthenticatedUsers'].includes(after.member))
    assert.ok(!['roles/owner','roles/editor'].includes(after.role))
  }
  if (r.type==='google_storage_bucket_iam_member') {
    const env = /-(dev|qa|prod)-/.exec(after.bucket)[1]
    assert.ok(after.member.includes('-'+env+'@'))
    if(after.bucket.endsWith('-input'))assert.ok(['roles/storage.bucketViewer','roles/storage.objectViewer'].includes(after.role))
  }
}
const outputs=provision.planned_values.outputs
assert.deepEqual(outputs.deployment_policy.value.allowedTemplates,['1'.repeat(64)])
const authFile=join(directory,'test-policy.json')
writeFileSync(authFile,JSON.stringify({
  issuer:'https://issuer.invalid',audience:'workbench',origin:'https://gateway.invalid',
  jwksUri:'https://issuer.invalid/keys',grants:[{model:'*',environment:'*',subject:'fixture',role:'administrator'}],
  subjects:{fixture:[]},gitHosts:['github.com'],...outputs.deployment_policy.value
}))
const store = createStore({kind:'sqlite',path:':memory:'})
try{
  // No network I/O. Validate resource allowlist, import preview and transactional commit.
  const ctx = {store,mode:'cloud',authFile,root:directory,catalog:outputs.store.value,healthpipe:''}
  const actor=principal(policy(ctx),'fixture')
  const input=outputs.configuration.value
  const unpinned = structuredClone(input)
  assert.ok(unpinned.datasets.every(row=>BigInt(row.inputManifest.split('#')[1]) > 2n ** 53n))
  unpinned.datasets[0].inputManifest = unpinned.datasets[0].inputManifest.split('#')[0] + '#0'
  const invalidPublication = await reviewConfig(ctx,actor,unpinned)
  assert.ok(invalidPublication.unresolved.some(message=>message.includes('object generation')),
    'A placeholder generation must be rejected before the example can be used.')
  const unauthorized = structuredClone(input)
  unauthorized.pipelines[0].templateSha256 = '2'.repeat(64)
  const blocked = await reviewConfig(ctx,actor,unauthorized)
  assert.ok(blocked.unresolved.some(message=>message.includes('template digest')),
    'Unknown template must fail closed. Preview issues: ' + [...new Set(blocked.unresolved)].join(' | '))
  const preview=await reviewConfig(ctx,actor,input)
  assert.deepEqual(preview.unresolved,[])
  await reviewConfig(ctx,actor,input,preview.hash)
  const registered = await configuration(ctx)
  assert.equal(registered.bindings.length,9)
  assert.equal(registered.models.length,3)
  for (const environment of registered.profiles) {
    const entries = registered.bindings.filter(b=>b.environment===environment.id)
    assert.equal(entries.filter(b=>!b.settings.project).length,2)
    const dedicated = entries.find(b=>b.settings.project)
    assert.notEqual(dedicated.settings.project,environment.settings.project)
    assert.notEqual(dedicated.settings.project,dedicated.settings.artifactProject)
    assert.notEqual(dedicated.settings.artifactRoot,environment.settings.artifactRoot)
  }
} finally {await store.close()}
console.log(JSON.stringify({
  attachChanges:0,provisionOnlyCreates:changes.length,authorities:1,catalogs:1,
  tablesAndViews:count('google_bigquery_table'),buckets:12,models:3,bindings:9,
  configurationImport:'passed',crossEnvironmentBucketRejection:'passed',templateDigestRejection:'passed',liveIAM:'not checked',
  monitoring,
}))
