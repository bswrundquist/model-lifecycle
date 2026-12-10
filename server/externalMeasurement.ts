import { z } from 'zod'
import type { Connect, Plugin } from 'vite'
import { readShared, localRequest, trustReceipt } from './workspace'
import { verifiedOutput } from './verifiedOutput'
import { activeBinding, matchesBinding } from '../src/domain/bindings'
import { resourcesFor } from '../src/domain/cloud'
import { activePolicy, byId } from '../src/domain/types'
import { validProof } from '../src/domain/evidence'

const pin = z.object({ uri: z.string(), generation: z.string(), sha256: z.string() })
const schema = z.object({
  modelVersion: z.string(),
  datasetId: z.string(),
  splitId: z.string(),
  metric: z.string(),
  scoringId: z.string(),
  rows: z.number().int().positive(),
  score: z.number().finite(),
  proof: z.object({
    scoringSpec: pin,
    artifact: pin,
    objects: z.record(z.string(), pin),
    populationSha256: z.string(),
    modelProject: z.string(),
    target: z.string(),
    horizon: z.number().int(),
    producer: z.string(),
    run: z.string(),
    evaluatorRun: z.string(),
  }),
})
const authorized = z.array(
  z.object({
    modelProject: z.string(),
    serviceAccount: z.string().email(),
    metric: z.string(),
    scoringId: z.string(),
    specSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
)
export function externalMeasurementPlugin(): Plugin {
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    if (req.url?.split('?')[0] !== '/api/measurement/verify') return next()
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (!localRequest(req) || req.method !== 'POST') {
        res.statusCode = 403
        res.end('{}')
        return
      }
      const params = new URL(req.url, 'http://localhost').searchParams,
        db = readShared().db
      const model = byId(db.models, params.get('model') ?? ''),
        project = byId(db.projects, model.projectId),
        policy = activePolicy(db, project)
      const evaluation = byId(db.evaluations, policy.evaluationId)
      const auth = authorized
        .parse(JSON.parse(process.env.ML_MEASUREMENT_PRODUCERS ?? '[]'))
        .find(
          (a) =>
            a.modelProject === project.id &&
            a.metric === policy.metric &&
            a.scoringId === evaluation.scoringId,
        )
      if (!auth)
        throw Error(
          'The ML owner has not registered an evaluator for this target, metric and scoring version.',
        )
      const binding = activeBinding('dev')
      if (!matchesBinding(resourcesFor(project, 'dev'), binding))
        throw Error('The external evaluator requires a registered Dev mapping.')
      const output = await verifiedOutput({
        binding,
        producer: auth.serviceAccount,
        run: params.get('run') ?? '',
        output: 'measurement',
      })
      const data = schema.parse(output.value),
        result = { ...data, proof: { ...data.proof, report: output.report } }
      if (
        !validProof(model, result) ||
        result.modelVersion !== model.pipelineVersion ||
        result.proof.evaluatorRun !== output.run ||
        result.proof.producer !== auth.serviceAccount ||
        result.proof.scoringSpec.sha256 !== auth.specSha256 ||
        result.scoringId !== auth.scoringId ||
        result.metric !== auth.metric
      )
        throw Error('The evaluator output differs from the model or approved scoring specification.')
      trustReceipt('measurement:' + result.proof.report.uri, result)
      res.end(JSON.stringify(result))
    } catch (e) {
      res.statusCode = 400
      res.end(
        JSON.stringify({
          error: e instanceof Error ? e.message : 'External measurement verification failed.',
        }),
      )
    }
  }
  return {
    name: 'verified-external-measurement',
    configureServer: (s) => {
      s.middlewares.use(handler)
    },
    configurePreviewServer: (s) => {
      s.middlewares.use(handler)
    },
  }
}
