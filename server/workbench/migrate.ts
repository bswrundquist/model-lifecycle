import { backup, DatabaseSync } from 'node:sqlite'
import { verifyAssertion, requireRole } from './auth'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, chmod, unlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseWorkspace } from '../../src/domain/migration'
import { bindingForRun } from '../../src/domain/bindings'
import { createStore, type Store } from '../catalog'
import { digest, ensure, options, uid, safeData } from './core'
import type { Json } from '../../src/corporate'
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
type Entry = { key: string; model?: string; environment?: string; value: Json }
function evidence(raw: string, source: string, version: number): Entry[] {
  const data = JSON.parse(raw)
  const entries: Entry[] = []
  function add(type: string, id: string, record: unknown, model?: string, environment?: string) {
    const key = digest({ source, version, type, id, model, environment })
    safeData(record)
    entries.push({
      key,
      model,
      environment,
      value: {
        source,
        version,
        type,
        id,
        record,
        historical: true,
        eligible: false,
        limitation: 'Historical evidence only. No verified workbench archive or model card.',
      },
    })
  }
  if (data.bindings && data.active) {
    for (const [id, b] of Object.entries({ ...data.archive, ...data.bindings }) as [
      string,
      { stage: string },
    ][])
      add('binding', id, b, undefined, b.stage)
  } else if (data.schema === 1 && data.projects) {
    const db = parseWorkspace(raw)
    for (const p of db.projects) add('project', p.id, p, p.id, 'dev')
    for (const p of db.policies) add('policy', p.id, p, p.projectId, 'dev')
    for (const d of db.datasets) {
      // Snapshot locations, ordered object inventory and schema are metadata.
      // The original bytes including optional input lists remain in the backup.
      const { inputList, ...metadata } = d
      add(
        'dataset',
        d.id,
        { ...metadata, inputListHash: inputList ? digest(inputList) : null },
        d.projectId,
        'dev',
      )
    }
    for (const d of db.definitions) add('split-policy', d.id, d, d.projectId, 'dev')
    for (const a of db.assignments) add('assignment', a.id, a, a.projectId, 'dev')
    for (const e of db.evaluations) add('evaluation-basis', e.id, e, e.projectId, 'dev')
    for (const e of db.experiments)
      add(
        'study',
        e.id,
        {
          id: e.id,
          context: e.context,
          template: e.template,
          searchSpaceId: e.searchSpaceId,
          policyId: e.policyId,
          pipelineRef: e.pipelineRef,
          budget: e.budget,
          createdAt: e.createdAt,
          finishedAt: e.finishedAt,
          winnerId: e.winnerId,
          state: e.state,
        },
        e.projectId,
        'dev',
      )
    for (const m of db.models) {
      const v = m.vertexSource
      const resource = v && bindingForRun(v.run, v.binding)
      add(
        'candidate',
        m.id,
        { ...m, binding: resource ?? null, recipe: v?.recipe ?? null, card: null },
        m.projectId,
        'dev',
      )
    }
    for (const d of db.decisions) add('decision', d.id, d, d.projectId, 'dev')
    for (const h of db.environmentHandoffs ?? []) add('handoff', h.id, h, h.projectId, h.stage)
    for (const j of db.jobs)
      add('evaluation', j.id, j, db.models.find((m) => m.id === j.modelId)?.projectId, 'dev')
    // Do not copy db.manifests. Legacy membership may contain patient observations.
  } else {
    const model = data.project_id ?? data.champion?.project_id ?? data.snapshot?.project
    ensure(
      typeof model === 'string' && (data.schema_version || data.registration),
      'Unsupported legacy export.',
    )
    const id = data.handoff_id ?? data.model_version_id ?? data.registration?.sha256 ?? sha(raw)
    const candidate = data.champion ?? data
    add(
      data.handoff_id || data.champion_revision ? 'handoff-export' : 'receipt',
      id,
      {
        schema: data.schema_version ?? data.format ?? null,
        modelVersion: candidate.model_version_id ?? null,
        issued:
          data.prepared_at ??
          data.created_at ??
          candidate.selection?.selected_at ??
          data.registration?.created_at ??
          null,
        artifact: candidate.artifacts ?? null,
        registration: data.registration ?? null,
        dataset: data.dataset ?? null,
        assignment: data.patient_assignment ?? null,
        definition: data.definition ?? null,
        assignments: data.assignments ?? null,
        runtime: candidate.runtime ?? null,
        training: candidate.training_data ?? null,
        evaluation: candidate.evaluation ?? null,
        selection: candidate.selection ?? null,
        provenance: candidate.provenance ?? null,
        champion: candidate.model_version_id ?? null,
        revision: candidate.champion_revision ?? null,
        destination: data.destination ?? null,
        destinationEvaluation: data.environment_evaluation ?? data.evaluation ?? null,
        qa: data.qa ?? null,
        score: candidate.selection?.score ?? data.evaluation?.score ?? null,
      },
      model,
      data.environment ?? 'dev',
    )
  }
  return entries
}
export async function migrate(store: Store, path: string, folder: string, actor: string) {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const sqlite = /\.sqlite3?$|\.db$/i.test(path)
  const temp = join(folder, uid() + '.sqlite')
  let bytes: Buffer
  const extra: Entry[] = []
  const snapshots: { version: number; body: string }[] = []
  if (sqlite) {
    const sql = new DatabaseSync(path, { readOnly: true })
    try {
      await backup(sql, temp)
    } finally {
      sql.close()
    }
    await chmod(temp, 0o600)
    const copy = new DatabaseSync(temp, { readOnly: true })
    try {
      for (const row of copy.prepare('SELECT version,body FROM revisions ORDER BY version').iterate()) {
        snapshots.push({ version: Number(row.version), body: String(row.body) })
      }
      // The classic server also persisted launches outside the revision log.
      // Keep their exact immutable request, resource pins and observation state.
      const tables = new Set(
        copy
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => String(r.name)),
      )
      if (tables.has('pipeline_launches')) {
        for (const row of copy
          .prepare('SELECT id,receipt,state,output FROM pipeline_launches ORDER BY id')
          .iterate()) {
          const receipt = JSON.parse(String(row.receipt))
          ensure(
            typeof receipt.request?.project === 'string' && typeof receipt.run === 'string',
            'Malformed historical launch receipt.',
          )
          const record = { receipt, state: row.state, output: row.output }
          safeData(record)
          const source = digest(record)
          extra.push({
            key: digest(['launch', row.id, source]),
            model: receipt.request.project,
            environment: receipt.stage ?? 'dev',
            value: {
              type: 'launch',
              id: row.id,
              record,
              source,
              historical: true,
              eligible: false,
              limitation: 'Original execution only. No verified workbench receipt.',
            },
          })
        }
      }
    } finally {
      copy.close()
    }
    bytes = await readFile(temp)
  } else {
    bytes = await readFile(path)
    snapshots.push({ version: 1, body: bytes.toString('utf8') })
  }
  const hash = sha(bytes),
    file = join(folder, hash + (sqlite ? '.sqlite' : '.json'))
  try {
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || sha(await readFile(file)) !== hash) throw e
  }
  if (sqlite) await unlink(temp)
  const conflicts = new Set<string>()
  let imported = 0
  const seen = new Set<string>()
  for (const snapshot of [...snapshots, null]) {
    const records = snapshot ? evidence(snapshot.body, sha(snapshot.body), snapshot.version) : extra
    for (const entry of records) {
      const { key, model, environment, value } = entry
      const content = digest([value.type, value.id, value.record])
      if (seen.has(content)) continue
      seen.add(content)
      const result = await store.transaction(async (tx) => {
        if (await tx.get('migration', key)) return 'replay'
        const meta = { model, environment, actor, action: 'import-legacy' }
        const row = value.record as Json
        if (value.type === 'project' && row.championId) {
          const index = digest([model, environment, row.revision])
          const prior = await tx.get<{ championId: string }>('quota', 'legacy-' + index)
          if (prior && prior.championId !== row.championId) {
            tx.put('migration', key, { ...value, conflict: true, prior: prior.championId }, meta)
            return 'conflict'
          }
          tx.put('quota', 'legacy-' + index, { championId: row.championId }, { project: false })
        }
        tx.put('migration', key, value, meta)
        return 'imported'
      })
      if (result === 'conflict') conflicts.add(model!)
      if (result === 'imported') imported++
      if (result === 'replay' && (await store.get<{ conflict?: boolean }>('migration', key))?.conflict)
        conflicts.add(model!)
    }
  }
  return { backup: file, sha256: hash, snapshots: snapshots.length, imported, conflicts: [...conflicts] }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const o = options()
  ensure(
    process.argv[2],
    'Specify the path to a browser export, historical handoff, stage bindings or SQLite workspace.',
  )
  const store = createStore(o.config)
  try {
    let actor = process.env.WB_OPERATOR || 'local-migration'
    if (o.authFile) {
      ensure(
        process.env.WB_MIGRATION_ASSERTION_FILE,
        'Supply a short-lived administrator assertion in WB_MIGRATION_ASSERTION_FILE.',
      )
      const token = (await readFile(process.env.WB_MIGRATION_ASSERTION_FILE, 'utf8')).trim()
      const principal = await verifyAssertion({ ...o, store }, token)
      requireRole(principal, '*', '*', 'administrator')
      actor = principal.id
    }
    for (const path of process.argv.slice(2)) {
      const result = await migrate(store, resolve(path), join(o.root, 'backups'), actor)
      console.log(JSON.stringify(result))
      if (result.conflicts.length) process.exitCode = 2
    }
  } finally {
    await store.close()
  }
}
