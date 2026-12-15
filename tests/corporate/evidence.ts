/** Check recorded synthetic results without launching training or trusting a self-issued digest. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { appRoot, digest, safeData } from '../../server/workbench/core'
import { contracts, publishSchemas } from '../../server/workbench/schemas'

type Row = {
  id: string
  environment: string
  score: number
  execution: string
  parity: boolean
  version: string
  cardSha: string
  handoff?: string
  comparisons?: string[]
}
const read = async (file: string, dir = 'docs/workbench/evidence') => {
  const value = JSON.parse(await readFile(join(appRoot, dir, file + '.json'), 'utf8'))
  safeData(value)
  return value
}
const ids = new Set<string>(),
  passes = new Set<string>()
const register = (id: string) => {
  assert.match(id, /^run-[0-9a-f-]{36}$/)
  assert.ok(!ids.has(id), 'Run ID reused across verification workspaces')
  ids.add(id)
}
await publishSchemas(true)
for (const n of [1, 2, 3]) {
  const report = await read('pass-' + n)
  assert.equal(report.mode, 'local')
  assert.deepEqual(report.sync, { pending: 0, quarantined: 0 })
  passes.add(report.passId)
  const rows: Row[] = report.runs
  assert.ok(rows.some((r) => r.id === report.restart && r.execution === 'succeeded'))
  for (const row of rows) {
    register(row.id)
    if (row.execution === 'succeeded') assert.equal(row.parity, true)
  }
  const chain = rows.filter((r) => r.execution === 'succeeded')
  assert.deepEqual(new Set(chain.map((v) => v.environment)), new Set(['dev', 'qa', 'prod']))
  assert.equal(chain.filter((r) => r.handoff).length, 1)
  if (report.full) {
    assert.ok(chain.some((r) => r.comparisons?.[0] === 'worse' && r.comparisons[1] === 'improved'))
    assert.ok(chain.some((r) => r.comparisons?.[0] === 'tied'))
  }
  const browser = await read('browser-' + n)
  assert.deepEqual(browser.errors, [])
  assert.deepEqual(browser.catalog, { pending: 0, quarantined: 0 })
  for (const r of browser.runs) register(r.id)
  assert.ok(browser.runs.some((r: Row) => r.environment === 'qa' && r.execution === 'failed'))
  assert.ok(browser.runs.some((r: Row) => r.environment === 'qa' && r.execution === 'succeeded'))
  assert.ok(browser.runs.some((r: Row) => r.environment === 'prod' && r.handoff))
  if (n === 1 || n === 3) {
    const downloads = await read('downloads-' + n)
    assert.equal(browser.runs.find((r: Row) => r.handoff).id, downloads.run)
    assert.equal(new Set(downloads.validated).size, 12)
  }
}
assert.equal(passes.size, 3)
const handoff = await read('handoff')
contracts.handoff.parse(handoff)
const { digest: signature, ...payload } = handoff
assert.equal(digest(payload), signature)
const report = await read('pass-3')
const prod = report.runs.find((v: Row) => v.id === handoff.runId)
assert.ok(prod)
assert.equal(prod.version, handoff.receipt.selectedModel.id)
assert.equal(prod.cardSha, handoff.card.sha256)
assert.equal(prod.handoff, signature)
assert.deepEqual(
  handoff.configuration.sourceLineage.map((s: Row) => s.environment),
  ['dev', 'qa'],
)
assert.deepEqual(
  handoff.receipt.split.roles.map((s: { name: string }) => s.name),
  ['train', 'tune', 'calibration', 'threshold', 'test'],
)
assert.equal(handoff.approvals.at(-1).context, handoff.decision.hash)
assert.equal(
  handoff.approvals.find((a: { gate: string }) => a.gate === 'acceptance').context,
  handoff.selectionDecision.hash,
)
const comparison = contracts.export.parse(await read('comparison'))
contracts.decision.parse(comparison.value)
const cancellation = await read('cancellation-report', 'tests/workbench/evidence')
assert.deepEqual(cancellation.states, ['running', 'cancel requested', 'cancelled'])
assert.ok(cancellation.job.endsWith('/' + cancellation.run))
assert.ok(!ids.has(cancellation.run))
assert.deepEqual(cancellation.errors, [])
assert.deepEqual(cancellation.catalog, { pending: 0, quarantined: 0 })
const native = await read('acceptance', 'workbench/runtime/evidence')
assert.equal(Object.keys(native.compiled).length, 7)
for (const [entry, sha] of Object.entries(native.compiled)) {
  assert.ok(
    native.runs.some(
      (v: { entryPoint: string; templateSha256: string; runtimeParity: boolean }) =>
        v.entryPoint === entry && v.templateSha256 === sha && v.runtimeParity,
    ),
  )
}
const docker = await read('docker', 'workbench/runtime/evidence')
assert.equal(docker.generationReplayAfterNewManifest, true)
assert.equal(docker.cardVersionReplay, true)
assert.equal(docker.stageIdempotent, true)
assert.equal(docker.cloudVerified, false)
console.log(
  JSON.stringify({
    independentApiPasses: passes.size,
    independentBrowserPasses: 3,
    distinctAppRunIds: ids.size,
    separateCancellationCheck: cancellation.run,
    verifiedEntryPoints: Object.keys(native.compiled).length,
    handoff: handoff.id,
    verifiedAgainst: 'retained synthetic evidence only',
    cloudValidation: false,
  }),
)
