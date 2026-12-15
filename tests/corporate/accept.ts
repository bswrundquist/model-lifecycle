/** End-to-end qualification. All state, publications and models are private to this pass. */
import assert from 'node:assert/strict'
import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, realpath, readFile, rename, writeFile, stat, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type {
  Command,
  Configuration,
  Dataset,
  DashboardResponse,
  DashboardSnapshot,
  Pipeline,
  Preview,
  RequestSpec,
  Review,
  Run,
  State,
} from '../../src/corporate'
import { createStore } from '../../server/catalog'
import { contracts } from '../../server/workbench/schemas'
import { evidence } from '../../src/wbExport'
import { applyUpdate, dashboardPath } from '../../src/workbench/updates'
const root = await realpath(await mkdtemp(join(tmpdir(), 'wb-pass-')))
const port = Number(process.env.WB_TEST_PORT ?? 18000 + Math.floor(Math.random() * 20000))
const base = 'http://127.0.0.1:' + port + '/api/wb/'
const full = process.argv.includes('--full')
const children = new Set<ChildProcess>()
// Synthetic generation can outlast the HTTP keepalive timeout. Keep the
// event loop available to observe connection close events during preparation.
function prepare(python: string, script: string, input: object) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(python, [script, 'prepare', '-'], { encoding: 'utf8', timeout: 120000 },
      (error, output) => error ? reject(error) : resolve(output))
    child.stdin!.on('error', reject).end(JSON.stringify(input))
  })
}
async function start(role: 'api' | 'worker') {
  const index = role === 'worker' ? 1 : 0
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/workbench/main.ts', role], {
    env: {
      ...process.env,
      WB_MODE: 'local',
      WB_ROOT: root,
      WB_AUTH_FILE: '',
      WB_PAUSE_WORKER: '',
      PORT: String(port + index),
    },
    stdio: 'inherit',
  })
  children.add(child)
  for (let i = 0; i < 150 && child.exitCode === null; i++) {
    if (
      await fetch('http://127.0.0.1:' + (port + index) + '/readyz')
        .then((v) => v.ok)
        .catch(() => false)
    )
      return child
    await wait(100)
  }
  throw Error('Startup failed for ' + role)
}
async function stop(child: ChildProcess) {
  if (child.exitCode === null && !child.signalCode) {
    const exit = once(child, 'exit')
    child.kill('SIGKILL')
    await exit
  }
  children.delete(child)
}
async function api<T>(action: string, body?: unknown, status = 200): Promise<T> {
  const res = await fetch(
    base + action,
    body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {},
  )
  const data = await res.json()
  assert.equal(res.status, status, action + ' ' + JSON.stringify(data).slice(0, 450))
  return data
}
let snapshot: DashboardSnapshot | undefined
let reading: Promise<DashboardSnapshot> | undefined
let incrementalRefreshes = 0
async function refresh() {
  const response = await api<DashboardResponse>(dashboardPath(snapshot))
  if (response.partial) incrementalRefreshes++
  snapshot = applyUpdate(snapshot, response)
  return snapshot
}
// Concurrent run observers share one refresh, as on the dashboard.
const state = () => reading ??= refresh().finally(() => { reading = undefined })
const command = (action: Command['action'], r: Run, extra: Partial<Command> = {}, status = 200) =>
  api<Run>('command', { action, runId: r.id, key: randomUUID(), ...extra }, status)
const approve = (r: Run) =>
  command('approve', r, {
    gate: r.pendingGate,
    hash: r.pendingGate === 'training' ? r.resolved.hash : r.decision?.hash,
    reason: 'Synthetic policy review ✓',
  })
const accept = (r: Run, status = 200) =>
  command('accept', r, { hash: r.decision!.hash, expectedRevision: r.decision!.incumbentRevision }, status)
async function review(spec: RequestSpec, ready = true) {
  const v = await api<Review>('preflight', spec)
  assert.equal(v.ready, ready, JSON.stringify(v.checks))
  return v
}
async function launch(spec: RequestSpec, double = false) {
  const v = await review(spec)
  const body = {
    action: 'launch',
    runId: v.runId,
    key: randomUUID(),
    request: v.request,
    hash: v.resolved!.hash,
  }
  const run = await api<Run>('command', body)
  assert.deepEqual(run.runtimeHistory, v.runtimeHistory)
  assert.equal(run.recommendation, v.recommendation)
  if (double) {
    const again = await api<Run>('command', body)
    assert.equal(run.operationId, again.operationId)
    await api('command', { ...body, request: { ...spec, environment: 'qa' } }, 409)
  }
  console.log('accepted', run.model, run.environment, run.id, run.execution)
  return run
}
async function until(run: Run, condition: (r: Run) => boolean = (r) => !!r.decision) {
  const deadline = Date.now() + 240000
  while (Date.now() < deadline) {
    const r = (await state()).runs.find((v) => v.id === run.id)!
    if (condition(r)) return r
    if (r.error || ['failed', 'cancelled', 'rejected'].includes(r.execution))
      throw Error(JSON.stringify([r.id, r.error, r.timeline]))
    await wait(500)
  }
  throw Error('Timed out ' + run.id)
}
async function upsert(config: Partial<Configuration>) {
  const preview = await api<Preview>('preview', { config })
  assert.deepEqual(preview.unresolved, [])
  await api('import', { config, hash: preview.hash })
  return preview
}
async function legacy(s: State) {
  const model = 'legacy',
    env = 'dev'
  const dataset = JSON.parse(
    await prepare('workbench/.venv/bin/python', 'workbench/legacy.py', { root, environment: env, model }),
  ) as Dataset
  Reflect.deleteProperty(dataset, 'ok')
  const staged = process.env.WB_TEST_LEGACY_COMMIT
  if (staged) {
    assert.match(staged, /^[a-f0-9]{40}$/)
    const graph = await readFile('vertex/model-lifecycle-smoke.yaml')
    assert.equal(createHash('sha256').update(graph).digest('hex'),process.env.WB_TEST_LEGACY_SHA256)
  }
  const pipeline: Pipeline = {
    id: 'legacy',
    revision: 0,
    adapter: 'legacy-v1',
    task: 'binary',
    name: 'Centroid',
    split: dataset.split,
    entryPoint: 'model-lifecycle-smoke',
    repository: 'https://github.com/bswrundquist/model-lifecycle',
    commit: staged ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  }
  const b = s.bindings.find((v) => v.id === 'admission--dev')!
  await upsert({
    models: [
      {
        id: model,
        name: 'Legacy centroid',
        owner: 'Synthetic',
        purpose: 'Compatibility',
        task: 'binary',
        horizon: 14,
        target: dataset.target,
        revision: 0,
      },
    ],
    pipelines: [pipeline],
    datasets: [dataset],
    bindings: [
      {
        ...b,
        id: dataset.id,
        model,
        settings: { budget: 1, cpu: 1, memory: 1 },
        policy: { ...b.policy, requireCard: false },
        revision: 0,
        pipeline: pipeline.id,
        dataset: dataset.id,
      },
    ],
  })
  const r = await until(await launch({ model, environment: env }))
  assert.equal(r.card, 'missing')
  assert.deepEqual(r.resolved.template.resources, { cpu: 1, memory: 1 })
  assert.equal(r.receipt?.parity, true)
  assert.equal((r.resolved.split.roles as unknown[]).length, 3)
}
const dev = { model: 'admission', environment: 'dev' }
async function run() {
  console.log('private workspace', root)
  let server = await start('api')
  assert.equal((await state()).models.length, 0)
  const s = await api<State>('bootstrap', {})
  assert.equal(s.pipelines.length, 7)
  if (process.argv.includes('--legacy-only')) {
    await start('worker')
    await legacy(s)
    console.log('PASS legacy-only')
    return
  }
  const get = (model: string) => s.datasets.find((d) => d.id === model + '--dev')!
  const duplicate = await api<Preview>('preview', { config: { models: s.models } })
  assert.deepEqual(duplicate.changes, [])
  await api('preflight', { ...dev, overrides: { project: 'unknown' } }, 400)
  await api('preflight', { ...dev, overrides: { operatingRule: { deployment: 'fixed', fixed: 1.1 } } }, 400)
  await review({ ...dev, overrides: { operatingRule: { min_confidence: 0.6 } } }, false)
  await review({ ...dev, dataset: 'admission--qa' }, false)
  await review({ ...dev, pipeline: 'simple-regression' }, false)
  await review({ ...dev, pipeline: 'advanced-classification', overrides: { budget: 1 } }, false)
  const first = await launch(dev, true)
  const cancelled = await launch(dev)
  assert.equal((await command('cancel', cancelled)).execution, 'cancelled')
  let worker = await start('worker')
  const started = await until(first, (r) => r.jobState === 'running')
  const folder = join(first.resolved.settings.pipelineRoot, first.model, first.environment, first.id)
  const claim = await readFile(join(folder, 'claim.json'), 'utf8')
  await Promise.all([stop(server), stop(worker)])
  server = await start('api')
  worker = await start('worker')
  await command('refresh', started)
  const before = incrementalRefreshes
  const recovered = await state()
  assert.equal(incrementalRefreshes, before + 1)
  assert.equal(recovered.runs.find(r => r.id === started.id)?.operationId, started.operationId)
  const candidate = await until(first)
  assert.equal(await readFile(join(folder, 'claim.json'), 'utf8'), claim)
  assert.equal(candidate.decision?.comparisons[0].outcome, 'no baseline')
  assert.equal(candidate.decision?.eligible, true)
  assert.equal(candidate.receipt?.parity, true)
  const check = async (r: Run, previewCutoff?: number) => {
    const result = await api('check-metrics', { runId: r.id, previewCutoff })
    const report = contracts['metric-check'].parse(evidence('metric-check', r.id, result)).value
    assert.equal(report.checks.test, Object.keys(r.receipt!.metrics).length)
    assert.equal(report.checks.baseline, Object.keys(r.receipt!.internal).length)
    assert.equal(report.checks.dummy, Object.keys(r.receipt!.dummy!).length)
    assert.deepEqual(report.finalMetrics.test, r.receipt!.metrics)
    assert.deepEqual(report.finalMetrics.baseline, r.receipt!.internal)
    assert.deepEqual(report.finalMetrics.dummy, r.receipt!.dummy)
    if (r.resolved.model.task === 'regression') {
      assert.equal(report.development,undefined)
    } else {
      assert.deepEqual(report.development?.classOrder,r.resolved.config.class_order)
      assert.equal(Object.keys(report.development!.rules).length,report.options.length)
    }
    assert.deepEqual(Object.entries(report.finalMetrics.definitions).filter(([,v]) => !v).map(([k]) => k), [])
    assert.ok(report.checks.boundsReplayed && report.checks.intervals > 0)
    assert.equal(report.basisId, r.receipt!.basis.id)
    assert.ok(!JSON.stringify(report).includes('test_metrics'))
    return report
  }
  const binaryCheck = await check(candidate, 0.35)
  assert.equal(binaryCheck.options.length, 15)
  assert.equal(binaryCheck.options.filter(o => o.selected).length, 1)
  assert.deepEqual(binaryCheck.options.find(o => o.name === 'fixed')!.metrics,
    binaryCheck.options.find(o => o.name === 'preview')!.metrics)
  await api('check-metrics', { runId: candidate.id, uri: 'gs://unregistered' }, 400)
  await api('check-metrics', { runId: candidate.id, previewCutoff: -0.01 }, 400)
  const previewRule = {deployment:'recall_at_max_alert_rate', max_alert_rate:0.2}
  await api('check-metrics', {runId:candidate.id, previewRule, previewCutoff:0.1}, 400)
  const alternate = contracts['metric-check'].parse(evidence('metric-check', candidate.id,
    await api('check-metrics', {runId:candidate.id, previewRule}))).value
  assert.deepEqual(alternate.previewRule, previewRule)
  assert.deepEqual(alternate.finalMetrics, binaryCheck.finalMetrics)
  assert.ok(alternate.options.find(o=>o.name==='preview')!.metrics!.alert_rate! <= 0.2)
  assert.deepEqual(alternate.options.filter(o=>o.name!=='preview'), binaryCheck.options.filter(o=>o.name!=='preview'))
  const priceRule = {deployment:'min_cost', fp_cost:2, fn_cost:9}
  const repriced = contracts['metric-check'].parse(evidence('metric-check', candidate.id,
    await api('check-metrics', {runId:candidate.id, previewRule:priceRule}))).value
  assert.deepEqual(repriced.development!.rules.preview,priceRule)
  assert.deepEqual(repriced.finalMetrics,binaryCheck.finalMetrics)
  assert.deepEqual(repriced.options.filter(o=>o.name!=='preview'), binaryCheck.options.filter(o=>o.name!=='preview'))
  for(const {name,metrics} of repriced.options)
    assert.equal(repriced.development!.pricing!.perRow[name],
      metrics ? (2 * metrics.fp! + 9 * metrics.fn!) / repriced.selectionRows : null)
  const card = candidate.receipt!.card!,
    index = candidate.receipt!.artifacts.findIndex((a) => a.uri === card.uri)
  const url = base + 'artifact/' + candidate.id + '/' + index
  const view = await fetch(url)
  assert.match(view.headers.get('content-security-policy')!, /sandbox/)
  assert.doesNotMatch(await view.text(), /<(script|iframe|form)\b/i)
  const raw = Buffer.from(await (await fetch(url + '?download=1')).arrayBuffer())
  assert.equal(createHash('sha256').update(raw).digest('hex'), card.sha256)
  assert.equal((await fetch(base + 'artifact/' + candidate.id + '/90000')).status, 404)
  const champion = await accept(candidate)
  await review({ model: 'admission', environment: 'qa', sourceRunId: champion.id,
    overrides: { operatingRule: { deployment: 'fixed', fixed: 0.66 } } }, false)
  await accept(candidate, 409)
  const config = champion.resolved
  const source = join(root, 'synthetic', 'dev')
  await rename(source, source + '.denied')
  await rename(config.archiveUri, config.archiveUri + '.denied')
  const qa = await until(await launch({ model: 'admission', environment: 'qa', sourceRunId: champion.id }))
  assert.equal(qa.pendingGate, 'acceptance')
  assert.notEqual(qa.resolved.dataset.fingerprint, config.dataset.fingerprint)
  assert.notEqual(qa.receipt!.selectedModel.id, champion.receipt!.selectedModel.id)
  assert.deepEqual(qa.resolved.config.thresholds, champion.resolved.config.thresholds)
  assert.equal(qa.resolved.origins.operatingRule, 'source recipe')
  assert.notEqual(qa.receipt!.metrics.threshold, champion.receipt!.metrics.threshold)
  assert.equal((qa.receipt!.config as { search: { budget: number } }).search.budget, 4)
  await accept(qa, 409)
  let reviewed = await approve(qa)
  if (full) {
    const binding = s.bindings.find((b) => b.id === 'admission--qa')!
    await upsert({
      bindings: [{ ...binding, policy: { ...binding.policy, minRows: binding.policy.minRows + 1 } }],
    })
    await accept(reviewed, 409)
    await command('reconcile', reviewed)
    const reevaluated = await until(
      reviewed,
      (r) => !!r.decision && r.decision.hash !== reviewed.decision!.hash,
    )
    assert.equal(reevaluated.pendingGate, 'acceptance')
    await command(
      'approve',
      reevaluated,
      { gate: 'acceptance', hash: reviewed.decision!.hash, reason: 'Old evidence' },
      409,
    )
    reviewed = await approve(reevaluated)
  }
  const qaChampion = await accept(reviewed)
  const requested = await launch({ model: 'admission', environment: 'prod', sourceRunId: qaChampion.id })
  assert.equal(requested.execution, 'approval pending')
  const prod = await until(await approve(requested))
  assert.equal(new Set([first, qa, prod].map((r) => r.resolved.dataset.fingerprint)).size, 3)
  assert.equal(prod.pendingGate, 'acceptance')
  assert.deepEqual(
    prod.resolved.sourceLineage?.map((v) => v.runId),
    [first.id, qa.id],
  )
  assert.deepEqual(
    prod.resolved.sourceLineage?.map((v) => v.environment),
    ['dev', 'qa'],
  )
  assert.equal(prod.resolved.sourceLineage?.at(-1)?.modelVersion, qa.receipt?.selectedModel.id)
  assert.ok(prod.checks?.some((v) => v.name === 'Pipeline and destination inputs' && v.status === 'verified'))
  const accepted = await accept(await approve(prod))
  assert.equal(accepted.pendingGate, 'handoff')
  let ready = await approve(accepted)
  if (process.argv.includes('--supersession')) {
    const b = s.bindings.find((v) => v.id === 'admission--prod')!
    await upsert({ bindings: [{ ...b, policy: { ...b.policy, margin: b.policy.margin + 0.002 } }] })
    await command('handoff', ready, { hash: accepted.decision!.hash }, 409)
    await command('reconcile', ready)
    const reviewed = await until(
      ready,
      (r) => r.pendingGate === 'handoff' && r.decision?.hash !== accepted.decision!.hash,
    )
    assert.equal(reviewed.evaluation, 'eligible')
    assert.equal(reviewed.selectionDecision!.hash, accepted.decision!.hash)
    assert.equal(reviewed.decision!.comparisons[0].outcome, 'no baseline')
    assert.equal(reviewed.accepted?.revision, accepted.accepted?.revision)
    await command(
      'approve',
      reviewed,
      { gate: 'handoff', hash: accepted.decision!.hash, reason: 'Superseded' },
      409,
    )
    ready = await approve(reviewed)
  }
  const issued = await command('handoff', ready, { hash: ready.decision!.hash })
  assert.deepEqual(await api('verify', issued.handoff), { valid: true, current: true })
  assert.deepEqual(await api('verify', { ...issued.handoff, model: 'wrong' }), {
    valid: false,
    current: false,
  })
  contracts.handoff.parse(issued.handoff)
  assert.deepEqual(await api('exports/' + issued.id + '/handoff'), issued.handoff)
  await writeFile(join(root, 'handoff.json'), JSON.stringify(issued.handoff, null, 2))
  await rename(source + '.denied', source)
  await rename(config.archiveUri + '.denied', config.archiveUri)
  const profile = s.profiles.find((v) => v.id === 'dev')!
  const changes = await upsert({
    profiles: [{ ...profile, settings: { ...profile.settings, costCenter: 'changed' } }],
  })
  assert.ok(changes.affected.includes('admission') && changes.affected.includes('state'))
  const original = (await state()).runs.find((r) => r.id === candidate.id)!
  assert.equal(original.resolved.hash, candidate.resolved.hash)
  assert.notEqual((await review(dev)).resolved!.settings.costCenter, original.resolved.settings.costCenter)
  if (full) {
    const weak = await until(await launch({ ...dev, overrides: { featureSet: 'weak' } }))
    const partial = await until(await launch({ ...dev, overrides: {
      featureSet: 'partial', operatingRule: { deployment: 'fixed', fixed: 0.375 },
    } }))
    assert.equal(partial.receipt!.metrics.threshold, 0.375)
    assert.equal(partial.resolved.origins.operatingRule, 'request')
    assert.equal(weak.runtimeHistory, undefined)
    assert.equal(partial.runtimeHistory, undefined)
    assert.equal(weak.decision!.comparisons[0].outcome, 'worse')
    assert.equal(
      weak.decision!.comparisons.find((c) => c.kind === 'dummy')?.baseline,
      weak.receipt?.dummy?.roc_auc,
    )
    assert.deepEqual(
      partial.decision!.comparisons.slice(0, 2).map((c) => c.outcome),
      ['worse', 'improved'],
    )
    const tie = await until(await launch(dev))
    assert.equal(tie.decision!.comparisons[0].outcome, 'tied')
    assert.deepEqual(tie.runtimeHistory?.samples.map(s=>s.runId), [candidate.id])
    assert.equal(tie.runtimeHistory.medianMs, Date.parse(candidate.finishedAt!) - Date.parse(candidate.startedAt!))
    const execution = await api<{value: Pick<Run, 'runtimeHistory' | 'recommendation'>}>('exports/' + tie.id + '/execution')
    assert.deepEqual(execution.value.runtimeHistory,tie.runtimeHistory)
    assert.equal(execution.value.recommendation,tie.recommendation)
    const [multi, reg] = await Promise.all([
      launch({ model: 'state', environment: 'dev', overrides: { operatingRule: { min_confidence: 0.67 } } }).then(r => until(r)),
      launch({ model: 'utilization', environment: 'dev' }).then(r => until(r)),
    ])
    const time = await until(await launch({ model: 'temporal', environment: 'dev',
      overrides: { operatingRule: { deployment: 'recall_at_max_alert_rate', max_alert_rate: 0.25 } } }))
    assert.equal(multi.receipt!.metrics.min_confidence, 0.67)
    assert.ok(multi.receipt!.metrics.review_count! > 0)
    assert.equal((await check(multi, 0.7)).options.find(o => o.selected)?.cutoff, 0.67)
    assert.equal((await check(reg)).options.length, 0)
    await api('check-metrics', {runId:multi.id, previewRule},400)
    await api('check-metrics', {runId:reg.id, previewCutoff:0.2},400)
    assert.ok((await check(time)).options.find(o => o.selected)!.metrics!.alert_rate! <= 0.25)
    assert.equal(multi.resolved.settings.project, config.settings.project)
    assert.notEqual(reg.resolved.settings.project, config.settings.project)
    assert.notEqual(reg.resolved.settings.project, reg.resolved.settings.artifactProject)
    assert.deepEqual(reg.resolved.catalog, config.catalog)
    assert.equal(time.resolved.dataset.split, 'group_temporal')
    for (const r of [multi, reg, time]) {
      assert.equal(r.receipt!.parity, true)
      await accept(r)
    }
    assert.notEqual(get('admission').inputManifest, get('state').inputManifest)
    await legacy(s)
    await writeFile(card.uri, 'tamper')
    assert.equal((await fetch(url)).status, 409)
    await rename(card.uri, card.uri + '.damaged')
    assert.equal((await fetch(url)).status, 404)
    const repaired = await until(await command('repair', candidate), (r) => !!r.repair)
    assert.equal(repaired.id, candidate.id)
    assert.equal(repaired.repair!.kind, 'card')
    assert.equal(repaired.repairStatus, 'ready')
    assert.equal(
      (await fetch(base + 'artifact/' + repaired.id + '/' + repaired.receipt!.artifacts.length)).status,
      200,
    )
    await writeFile(card.uri, raw)
    const cancel = await launch(dev)
    await until(cancel, (r) => r.jobState === 'running')
    assert.equal((await command('cancel', cancel)).execution, 'cancel requested')
    await until(cancel, (r) => ['cancelled', 'succeeded'].includes(r.execution))
    const python = join(process.env.HEALTHPIPE_ROOT ?? '../vertex-ai-pipelines', '.venv/bin/python')
    const publication = JSON.parse(
      await prepare(python, 'workbench/runtime/worker.py', { root, environment: 'dev', publication: 'followup' }),
    )
    const updated = {
      ...publication.datasets.binary,
      id: 'admission-followup',
      revision: 0,
      model: 'admission',
    }
    await upsert({ datasets: [updated] })
    const rescored = await until(await launch({ ...dev, dataset: updated.id }))
    assert.notEqual(rescored.receipt!.basis.id, champion.receipt!.basis.id)
    assert.equal(rescored.decision!.comparisons[0].reevaluated, true)
    assert.equal(rescored.decision!.comparisons[0].baselineId, champion.id)
    assert.deepEqual(
      (await state()).runs.find((v) => v.id === champion.id)!.receipt!.metrics,
      champion.receipt!.metrics,
    )
  }
  await stop(worker)
  const store = createStore({ kind: 'sqlite', path: join(root, 'operations.sqlite') })
  while ((await store.pending()).pending) await store.project(200)
  const report = await api<{ events: unknown[] }>('history?kind=champion&model=admission&limit=10')
  assert.equal(report.events.length, 3)
  assert.equal((await store.pending()).quarantined, 0)
  await store.close()
  const final = await state()
  const complete = applyUpdate(undefined, await api<DashboardResponse>('state'))
  assert.deepEqual(final.runs, complete.runs)
  assert.deepEqual(new Map(final.champions.map(c => [c.id, c])), new Map(complete.champions.map(c => [c.id, c])))
  assert.deepEqual(final.sync, complete.sync)
  assert.equal(final.cursor, complete.cursor)
  for (const r of final.runs) {
    contracts.resolved.parse(r.resolved)
    if (r.receipt) contracts.receipt.parse(r.receipt)
    if (r.decision) contracts.decision.parse(r.decision)
  }
  const result = {
    schemaVersion: 1,
    passId: randomUUID(),
    full,
    checkedAt: new Date().toISOString(),
    restart: started.id,
    incrementalRefreshes,
    mode: final.mode,
    sync: final.sync,
    champions: final.champions,
    runs: final.runs.map((r) => ({
      id: r.id,
      operation: r.operationId,
      model: r.model,
      environment: r.environment,
      source: r.request.sourceRunId,
      execution: r.execution,
      ingestion: r.ingestion,
      evaluation: r.evaluation,
      score: r.decision?.comparisons[0].candidate,
      metric: r.decision?.policy.metric,
      comparisons: r.decision?.comparisons.map((c) => c.outcome),
      parity: r.receipt?.parity,
      card: r.card,
      config: r.resolved.configSha256,
      template: r.resolved.template.sha256,
      rows: r.receipt?.basis.rows,
      version: r.receipt?.selectedModel.id,
      timingSamples: r.runtimeHistory?.samples.map(sample=>sample.runId),
      cardSha: r.receipt?.card?.sha256,
      handoff: r.handoff?.digest,
    })),
  }
  await writeFile(join(root, 'summary.json'), JSON.stringify(result, null, 2))
  await writeFile(
    join(root, 'comparison.json'),
    JSON.stringify(evidence('comparison', qa.id, qa.decision), null, 2),
  )
  await access(join(root, 'handoff.json'))
  assert.ok((await stat(join(root, 'summary.json'))).size)
  console.log('PASS', result.passId, 'records', result.runs.length, root)
}
try {
  await run()
} finally {
  await Promise.all([...children].map(stop))
}
