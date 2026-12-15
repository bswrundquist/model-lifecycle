import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Connect, Plugin } from 'vite'
import { activeBinding } from '../src/domain/bindings'
import { exportHandoff } from '../src/domain/engine'
import { destinationProblem, sourceForStage, promotionKey } from '../src/domain/environments'
import { resourcesFor } from '../src/domain/cloud'
import { promotedDataSchema } from '../src/domain/qa'
import { byId } from '../src/domain/types'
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
      const destination = activeBinding(stage)
      if (!destination.horizons[p.id]) throw Error('Register an approved destination publication before retraining.')
      if (!champion.provenance.training_recipe) throw Error('Missing training recipe. Retrain with a registered pipeline first.')
      const { stdout } = await exec('uv', ['run', 'data/promote_release.py', p.id, stage, destination.revision],
        { cwd: root, timeout: 900000 })
      const pins = promotedDataSchema.parse(JSON.parse(stdout))
      if (![pins.dataset, pins.split, pins.input, pins.registration].every(pin =>
        !pin || pin.uri.startsWith('gs://' + resources.bucketName + '/' + p.id + '/')))
        throw Error('Destination changed during promotion. Refresh and retry.')
      trustReceipt(promotionKey({ projectId: p.id, stage, resources, champion, qaHandoffId: source.qaId }), pins)
      res.end(JSON.stringify(pins))
    } catch (error) {
      res.statusCode = 409
      const message = error instanceof Error && !('cmd' in error) ? error.message :
        'Could not verify the approved destination inputs. Check the publication and evaluator access.'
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
