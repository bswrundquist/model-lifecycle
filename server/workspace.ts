import type { VertexSource } from '../src/domain/vertex'
import type { ChallengerReport } from '../src/domain/releases'
import { reportForModel } from '../src/domain/releases'
import type { VerificationState } from '../src/domain/verification'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { IncomingMessage } from 'node:http'
import type { Connect, Plugin } from 'vite'
import { makeFreshWorkspace } from '../src/domain/seed'
import { mergeHistory, migrateHistory, parseWorkspace } from '../src/domain/migration'
import { byId, type Database } from '../src/domain/types'
import { promotionKey, prepareEnvironmentHandoff, type EnvironmentHandoff } from '../src/domain/environments'
import { applyThreshold } from '../src/domain/engine'
import { approvedFor } from '../src/domain/equivalence'
import { comparable, side, validProof } from '../src/domain/evidence'

export function localRequest(req: IncomingMessage): boolean {
  const host = req.headers.host ?? ''
  return (
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) &&
    req.headers['x-model-lifecycle'] === 'workspace' &&
    req.headers['sec-fetch-site'] !== 'cross-site' &&
    (!req.headers.origin || ['http://' + host, 'https://' + host].includes(req.headers.origin))
  )
}

let storage: DatabaseSync | undefined
export function database(): DatabaseSync {
  if (storage) return storage
  const path = process.env.ML_WORKSPACE_DB || join(homedir(), '.model-lifecycle', 'workspace.sqlite')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const sql = new DatabaseSync(path)
  sql.exec(
    'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS revisions (version INTEGER PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS imports (digest TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS verified (identity TEXT PRIMARY KEY, body TEXT NOT NULL)',
  )
  sql.exec('CREATE TABLE IF NOT EXISTS model_replays (identity TEXT PRIMARY KEY, body TEXT NOT NULL)')
  sql.exec(`
    CREATE TABLE IF NOT EXISTS pipeline_versions (id TEXT PRIMARY KEY, body TEXT NOT NULL, retired INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS pipeline_defaults (project TEXT PRIMARY KEY, version TEXT, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pipeline_qualifications (version TEXT, project TEXT, body TEXT NOT NULL, PRIMARY KEY(version, project));
    CREATE TABLE IF NOT EXISTS pipeline_launches (id TEXT PRIMARY KEY, receipt TEXT NOT NULL, state TEXT NOT NULL, output TEXT NOT NULL, error TEXT);
    CREATE TABLE IF NOT EXISTS explorations (id TEXT PRIMARY KEY, project TEXT NOT NULL, body TEXT NOT NULL);
  `)
  sql.prepare('INSERT OR IGNORE INTO revisions VALUES(1,?)').run(JSON.stringify(makeFreshWorkspace()))
  storage = sql
  return sql
}
/** Serialize server-owned commands with workspace revisions, also across server processes. */
export function atomic<T>(work: () => T): T {
  const sql = database()
  sql.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    sql.exec('COMMIT')
    return result
  } catch (error) {
    sql.exec('ROLLBACK')
    throw error
  }
}
export function lastReplay(identity: string): VerificationState {
  const sql = database()
  const row = sql.prepare('SELECT body FROM model_replays WHERE identity=?').get(identity)
  return row ? JSON.parse(String(row.body)) : {}
}

export function saveReplay(identity: string, state: VerificationState): void {
  database().prepare('INSERT OR REPLACE INTO model_replays VALUES(?,?)').run(identity, JSON.stringify(state))
}

export function trustReceipt(identity: string, receipt: unknown): void {
  const sql = database()
  const body = JSON.stringify(receipt)
  sql.prepare('INSERT OR IGNORE INTO verified VALUES(?,?)').run(identity, body)
  if (!isTrusted(identity, receipt))
    throw Error('The immutable receipt conflicts with its earlier verification.')
}
export function isTrusted(identity: string, receipt: unknown): boolean {
  const row = database().prepare('SELECT body FROM verified WHERE identity=?').get(identity)
  return typeof row?.body === 'string' && isDeepStrictEqual(JSON.parse(row.body), receipt)
}
export function readShared(): { version: number; db: Database } {
  const row = database()
    .prepare('SELECT version,body FROM revisions ORDER BY version DESC LIMIT 1')
    .get()!
  return { version: Number(row.version), db: parseWorkspace(String(row.body)) }
}
function verifyUpdate(old: Database, next: Database): void {
  if (next.mode !== 'live') throw Error('This endpoint stores live activity.')
  for (const k of [
    'decisions',
    'datasets',
    'definitions',
    'evaluations',
    'policies',
    'assignments',
  ] as const) {
    for (const row of old[k])
      if (
        !isDeepStrictEqual(
          next[k].find((r) => r.id === row.id),
          row,
        )
      )
        throw Error('Frozen record changed: ' + row.id)
  }
  for (const m of old.models) {
    const current = byId(next.models, m.id)
    if (
      !isDeepStrictEqual(m.artifacts, current.artifacts) ||
      m.projectId !== current.projectId ||
      m.pipelineVersion !== current.pipelineVersion ||
      (m.vertexSource && !isDeepStrictEqual(m.vertexSource, current.vertexSource)) ||
      (m.training && !isDeepStrictEqual(m.training, current.training))
    )
      throw Error('Previously recorded model lineage is immutable.')
  }
  for (const j of old.jobs)
    if (j.measurement?.proof && !next.jobs.some((n) => n.id === j.id))
      throw Error('A verified measurement cannot be removed.')
  for (const job of next.jobs) {
    const before = old.jobs.find((x) => x.id === job.id)
    if (isDeepStrictEqual(before, job)) continue
    if (before?.measurement?.proof) throw Error('A verified measurement is immutable.')
    if (
      job.measurement &&
      !isTrusted('measurement:' + job.measurement.proof?.report.uri, job.measurement)
    )
      throw Error('The evaluator has not verified this measurement.')
  }
  const added = next.decisions.slice(old.decisions.length)
  if (!isDeepStrictEqual(next.decisions.slice(0, old.decisions.length), old.decisions))
    throw Error('Decision order changed.')
  const heads = new Map(old.projects.map((p) => [p.id, { id: p.championId, revision: p.revision }]))
  const decided = new Set(old.decisions.map((d) => d.challengerId))
  for (const d of added) {
    const p = byId(next.projects, d.projectId),
      policy = byId(next.policies, p.policyId)
    const head = heads.get(p.id) ?? { id: null, revision: 0 }
    const evidence = (id: string) => {
      const m = byId(next.models, id),
        j = next.jobs.find(
          (x) =>
            x.modelId === id && x.evaluationId === policy.evaluationId && x.metric === policy.metric,
        )
      const ev = byId(next.evaluations, policy.evaluationId),
        split = byId(next.assignments, ev.assignmentId)
      if (
        !j?.measurement ||
        j.state !== 'completed' ||
        j.evidenceKind !== 'measured' ||
        j.measurement.modelVersion !== m.pipelineVersion ||
        j.measurement.scoringId !== ev.scoringId ||
        j.measurement.metric !== policy.metric ||
        !approvedFor(j.measurement, ev.datasetId, ev.assignmentId) ||
        j.measurement.rows !== split.publishedAudit?.counts.held_out_evaluation.rows ||
        m.training?.datasetId !== j.measurement.datasetId ||
        m.training?.assignmentId !== j.measurement.splitId ||
        j.projectId !== p.id ||
        !validProof(m, j.measurement) ||
        j.score !== j.measurement.score ||
        !isTrusted('measurement:' + j.measurement.proof?.report.uri, j.measurement)
      )
        throw Error('A verified result is required for each model.')
      return side(j, m)
    }
    const c = evidence(d.challengerId),
      i = head.id ? evidence(head.id) : null
    const threshold = applyThreshold(c.score, i?.score ?? null, policy)
    const chosen = threshold.promote ? c.modelId : i?.modelId
    if (
      !chosen ||
      decided.has(d.challengerId) ||
      d.historical ||
      d.target !== p.target ||
      d.horizon !== p.horizon ||
      d.improvement !== threshold.improvement ||
      d.percentage !== threshold.percentage ||
      !isDeepStrictEqual(d.policy, policy) ||
      d.evaluationId !== policy.evaluationId ||
      d.previousChampionId !== head.id ||
      d.revision !== head.revision + Number(threshold.promote) ||
      chosen !== d.championId ||
      d.challengerScore !== c.score ||
      d.previousScore !== (i?.score ?? null) ||
      d.score !== (threshold.promote ? c.score : i?.score) ||
      d.outcome !== (threshold.promote ? 'Champion updated' : 'Champion retained') ||
      !isDeepStrictEqual(d.evidence, { challenger: c, incumbent: i }) ||
      (i && !comparable(c.measurement!, i.measurement!))
    )
      throw Error('The selection differs from the current policy, incumbent or measurement.')
    heads.set(p.id, { id: chosen, revision: d.revision })
    decided.add(d.challengerId)
  }
  for (const p of next.projects) {
    const h = heads.get(p.id)
    if (p.championId !== (h?.id ?? null) || p.revision !== (h?.revision ?? 0))
      throw Error('The champion requires a verified decision.')
  }
  const working = structuredClone(next)
  working.environmentHandoffs = structuredClone(old.environmentHandoffs ?? [])
  for (const before of old.environmentHandoffs ?? []) {
    const updated = byId(next.environmentHandoffs ?? [], before.id)
    if (isDeepStrictEqual(before, updated)) continue
    // A frozen handoff only gains its environment run, evaluation and release, each written by the server.
    const frozen = ({ environmentRun: _r, evaluation: _e, release: _l, ...rest }: EnvironmentHandoff) => rest
    if (!isDeepStrictEqual(frozen(before), frozen(updated)) || (before.evaluation && !isDeepStrictEqual(before.evaluation, updated.evaluation)))
      throw Error('Frozen handoff or certification changed.')
    if (!isDeepStrictEqual(before.release, updated.release) &&
        (before.release || !updated.release || !isTrusted('environment-release:' + before.id, updated.release)))
      throw Error('A release is recorded once, by this server, after it verifies the handoff.')
    const run = updated.environmentRun,
      evaluation = updated.evaluation
    if (!isDeepStrictEqual(before.environmentRun, run) &&
        (!run || !isTrusted('environment-run:' + before.id + ':' + run.launchId, run)))
      throw Error('The environment run was not recorded by this server.')
    if (evaluation && !before.evaluation && !isTrusted('environment-evaluation:' + before.id, evaluation))
      throw Error('The environment evaluation was not recorded by this server.')
    byId(working.environmentHandoffs, before.id).environmentRun = run
    byId(working.environmentHandoffs, before.id).evaluation = evaluation
    if (updated.release) byId(working.environmentHandoffs, before.id).release = updated.release
  }
  for (const handoff of (next.environmentHandoffs ?? []).slice(working.environmentHandoffs.length)) {
    const qa = handoff.qaHandoffId && byId(working.environmentHandoffs, handoff.qaHandoffId)
    if (qa && (qa.evaluation?.outcome !== 'passed' || !isTrusted('environment-evaluation:' + qa.id, qa.evaluation)))
      throw Error('QA has not passed in its own environment.')
    if (handoff.environmentRun || handoff.evaluation || handoff.release)
      throw Error('A new handoff starts without an environment run.')
    if (handoff.stage === 'qa') {
      const d = byId(next.decisions, handoff.champion.selection.decision_id)
      for (const evidence of [d.evidence?.challenger, d.evidence?.incumbent].filter(Boolean)) {
        const m = evidence?.measurement
        if (!m?.proof || !isTrusted('measurement:' + m.proof.report.uri, m))
          throw Error('QA needs independently verified selection evidence.')
      }
    }
    if (!handoff.promotedData || !isTrusted(promotionKey(handoff), handoff.promotedData))
      throw Error('The destination snapshot and split require a verified copy.')
    const expected = prepareEnvironmentHandoff(
      working,
      {
        projectId: handoff.projectId,
        stage: handoff.stage,
        decisionId: handoff.champion.selection.decision_id,
        qaId: handoff.qaHandoffId,
        promotedData: handoff.promotedData,
        resources: handoff.resources,
      },
      handoff.createdAt,
    )
    expected.id = handoff.id
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(expected)), handoff))
      throw Error('Handoff differs from its frozen source.')
  }
  if (
    !isDeepStrictEqual(
      JSON.parse(JSON.stringify(working.environmentHandoffs)),
      next.environmentHandoffs ?? [],
    )
  )
    throw Error('Handoff history changed.')
  for (const p of old.projects) byId(next.projects, p.id)
}
/**
 * Imported browser history may add handoffs, but never results this server did not record itself.
 * An environment run, evaluation or release on an imported handoff that does not match its trusted
 * receipt is removed, with the results that depend on it, so the rest of the history still imports and
 * the handoff can be run again. A legacy QA check cannot be verified at all, so it is removed too.
 * Returns the ids of the handoffs that lost results.
 */
export function stripUnverifiedHandoffResults(old: Database, next: Database): string[] {
  const known = new Set((old.environmentHandoffs ?? []).map((h) => h.id))
  const stripped: string[] = []
  for (const h of next.environmentHandoffs ?? []) {
    if (known.has(h.id)) continue
    const trusted = {
      run: !h.environmentRun || isTrusted('environment-run:' + h.id + ':' + h.environmentRun.launchId, h.environmentRun),
      evaluation: !h.evaluation || isTrusted('environment-evaluation:' + h.id, h.evaluation),
      release: !h.release || isTrusted('environment-release:' + h.id, h.release),
    }
    if (trusted.run && trusted.evaluation && trusted.release && !h.qaEvidence) continue
    delete h.qaEvidence
    // An evaluation rests on its run and a release on its evaluation, so each goes with what it rests on.
    if (!trusted.run) delete h.environmentRun
    if (!trusted.run || !trusted.evaluation) delete h.evaluation
    delete h.release
    stripped.push(h.id)
  }
  return stripped
}

/**
 * Places imported handoffs in the shared order. The handoffs already here keep their order. An imported
 * handoff goes before the first one prepared after it, so an older import never becomes a project's
 * latest handoff. One that lost results goes first of all: it can never replace a handoff this server
 * holds, which would otherwise block that handoff's release.
 */
export function placeImportedHandoffs(old: Database, next: Database, stripped: string[]): void {
  if (!next.environmentHandoffs) return
  const known = new Set((old.environmentHandoffs ?? []).map((h) => h.id))
  const lost = new Set(stripped)
  const placed = next.environmentHandoffs.filter((h) => known.has(h.id))
  const imported = next.environmentHandoffs
    .filter((h) => !known.has(h.id))
    .sort((a, b) => a.createdAt - b.createdAt)
  for (const h of imported.filter((h) => !lost.has(h.id))) {
    const at = placed.findIndex((other) => other.createdAt > h.createdAt)
    placed.splice(at < 0 ? placed.length : at, 0, h)
  }
  next.environmentHandoffs = [...imported.filter((h) => lost.has(h.id)), ...placed]
}
/** Called inside the same SQLite transaction as the experiment nomination. */
export function persistShared(db: Database): void {
  const current = readShared()
  verifyUpdate(current.db, db)
  verifyManagedModels(db)
  database()
    .prepare('INSERT INTO revisions VALUES(?,?)')
    .run(current.version + 1, JSON.stringify(db))
}

export function verifiedNominee(
  source: VertexSource,
): { report: ChallengerReport; source: VertexSource } | undefined {
  const row = database()
    .prepare('SELECT body FROM verified WHERE identity=?')
    .get('nominee:' + source.run)
  if (!row) return
  const saved = JSON.parse(String(row.body))
  if (isDeepStrictEqual(saved.source, source)) return saved
}
function verifyManagedModels(db: Database): void {
  const reserved = database().prepare('SELECT 1 FROM pipeline_launches WHERE id=?')
  const managedRun = (run?: string): boolean => {
    const id = run?.split('/').at(-1) ?? ''
    return /^ml-(?:trial|qual)-/.test(id) || (id.startsWith('ml-ui-') && Boolean(reserved.get(id)))
  }
  for (const m of db.models) {
    if (
      !m.vertexSource?.recipe &&
      !managedRun(m.provenance.pipeline_run_ref) &&
      !managedRun(m.vertexSource?.run)
    )
      continue
    const saved = m.vertexSource && verifiedNominee(m.vertexSource)
    if (!saved) throw Error('This pipeline has no verified challenger nomination.')
    const report = reportForModel(m)
    if (saved.report.name === undefined && report.name === report.model_version_id)
      delete report.name
    if (
      !isDeepStrictEqual(saved.report, JSON.parse(JSON.stringify(report))) ||
      !isDeepStrictEqual(m.parameters, saved.source.parameters ?? {})
    )
      throw Error('The challenger differs from its verified recipe or fitted bundle.')
  }
}
export function workspacePlugin(): Plugin {
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    const path = req.url?.split('?')[0]
    if (path !== '/api/workspace' && path !== '/api/workspace/migrate') return next()
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    if (!localRequest(req)) {
      res.statusCode = 403
      res.end('{}')
      return
    }
    try {
      if (req.method === 'GET' && path === '/api/workspace') {
        const knownVersion = req.headers['if-none-match']
        if (knownVersion) {
          const latest = database().prepare('SELECT version FROM revisions ORDER BY version DESC LIMIT 1').get()
          if (knownVersion === String(latest?.version)) {
            res.statusCode = 304
            res.end()
            return
          }
        }
        res.end(JSON.stringify(readShared()))
        return
      }
      if (req.method !== (path.endsWith('/migrate') ? 'POST' : 'PUT')) {
        res.statusCode = 405
        res.end('{}')
        return
      }
      let size = 0
      const chunks: Buffer[] = []
      for await (const part of req) {
        const chunk = Buffer.from(part)
        size += chunk.length
        if (size > 32 * 1024 * 1024) throw Error('Workspace exceeds the 32 MiB import limit.')
        chunks.push(chunk)
      }
      const raw = Buffer.concat(chunks).toString('utf8'),
        sql = database()
      sql.exec('BEGIN IMMEDIATE')
      try {
        const current = readShared()
        if (String(current.version) !== req.headers['if-match']) {
          sql.exec('ROLLBACK')
          res.statusCode = 409
          res.end('{}')
          return
        }
        let db: Database
        let stripped: string[] = []
        if (path.endsWith('/migrate')) {
          const digest = createHash('sha256').update(raw).digest('hex')
          if (sql.prepare('SELECT digest FROM imports WHERE digest=?').get(digest)) {
            sql.exec('ROLLBACK')
            res.end(JSON.stringify(current))
            return
          }
          db = mergeHistory(current.db, migrateHistory(raw))
          stripped = stripUnverifiedHandoffResults(current.db, db)
          placeImportedHandoffs(current.db, db, stripped)
          sql.prepare('INSERT INTO imports VALUES(?)').run(digest)
        } else {
          db = parseWorkspace(raw)
          verifyUpdate(current.db, db)
        }
        verifyManagedModels(db)
        const version = current.version + 1
        sql.prepare('INSERT INTO revisions VALUES(?,?)').run(version, JSON.stringify(db))
        sql.exec('COMMIT')
        res.end(JSON.stringify({ version, db, ...(stripped.length && { stripped }) }))
      } catch (e) {
        sql.exec('ROLLBACK')
        throw e
      }
    } catch (e) {
      res.statusCode = 400
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : 'Workspace request failed.' }))
    }
  }
  return {
    name: 'shared-model-history',
    configureServer: (s) => {
      s.middlewares.use(handler)
    },
    configurePreviewServer: (s) => {
      s.middlewares.use(handler)
    },
  }
}
