import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Connect, Plugin } from 'vite'
import { activeBinding } from '../src/domain/bindings'
import { exportHandoff } from '../src/domain/engine'
import { destinationProblem, sourceForStage, promotionKey } from '../src/domain/environments'
import { resourcesFor } from '../src/domain/cloud'
import { promotedDataSchema } from '../src/domain/qa'
import { byId } from '../src/domain/types'
import registry from '../infra/stage-bindings.json' with { type: 'json' }
import { localRequest, readShared, trustReceipt } from './workspace'

const exec = promisify(execFile)

function handler(root: string): Connect.NextHandleFunction {
  return async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/api/promotion/data') return next()
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (req.method !== 'POST' || !localRequest(req)) {
        res.statusCode = 403
        return res.end('{}')
      }
      const db = readShared().db
      const p = byId(db.projects, url.searchParams.get('project') ?? '')
      const stage = url.searchParams.get('stage')
      if (stage !== 'qa' && stage !== 'prod') throw Error('Choose QA or Prod.')
      const source = sourceForStage(db, p, stage)
      if (!source || source.decisionId !== url.searchParams.get('decision') ||
          (source.qaId ?? '') !== url.searchParams.get('qa'))
        throw Error('The release source changed. Refresh Promotion.')
      const resources = resourcesFor(p, stage)
      const problem = destinationProblem(db.mode, stage, resources)
      if (problem) throw Error(problem)
      const qa = source.qaId ? byId(db.environmentHandoffs ?? [], source.qaId) : undefined
      const champion = qa?.champion ?? exportHandoff(db, source.modelId, Date.now(), source.decisionId)
      const pair = qa?.promotedData
      const training = pair ? {
        dataset_version_id: 'gcs-dataset-' + pair.dataset.sha256,
        snapshot_manifest_uri: pair.dataset.uri, snapshot_manifest_generation: pair.dataset.generation,
        split_version_id: 'gcs-split-' + pair.split.uri.split('/').at(-2),
        split_manifest_uri: pair.split.uri, split_manifest_generation: pair.split.generation,
        split_sha256: pair.split.sha256,
      } : champion.training_data
      const origin = stage === 'prod' ? activeBinding('qa') :
        Object.values({ ...registry.bindings, ...registry.archive }).find(b =>
          b.stage === 'dev' && training.snapshot_manifest_uri.startsWith('gs://' + b.dataBucket + '/' + p.id + '/'))
      if (!origin) throw Error('The champion needs a registered source data bucket.')
      // Prod copies the training inputs QA trained on, so its rerun reads the same rows.
      const inputs = pair?.registration && pair.input ? [JSON.stringify(pair.registration), JSON.stringify(pair.input)] : []
      const { stdout } = await exec('uv', ['run', 'data/promote_release.py', p.id, stage,
        origin.revision, activeBinding(stage).revision, JSON.stringify(training), ...inputs], { cwd: root, timeout: 900000 })
      const pins = promotedDataSchema.parse(JSON.parse(stdout))
      if (![pins.dataset, pins.split, pins.input, pins.registration].every(pin =>
        !pin || pin.uri.startsWith('gs://' + resources.bucketName + '/' + p.id + '/')))
        throw Error('Destination changed during promotion. Refresh and retry.')
      trustReceipt(promotionKey({ projectId: p.id, stage, resources, champion, qaHandoffId: source.qaId }), pins)
      res.end(JSON.stringify(pins))
    } catch (error) {
      res.statusCode = 409
      const message = error instanceof Error && !('cmd' in error) ? error.message :
        'Could not copy and verify the frozen data. Check source and destination bucket access, then retry.'
      res.end(JSON.stringify({ error: message }))
    }
  }
}
export function promoteDataPlugin(): Plugin {
  return {
    name: 'promote-release-data',
    configureServer(s) { s.middlewares.use(handler(s.config.root)) },
    configurePreviewServer(s) { s.middlewares.use(handler(s.config.root)) },
  }
}
