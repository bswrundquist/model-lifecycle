import { join } from 'node:path'
import type { Configuration, Dataset, Pipeline, Settings } from '../../src/corporate'
import { discover, invoke, reference } from './process'
import { bindingId, reviewConfig } from './config'
import { requireRole, type Principal } from './auth'
import { ensure, type Context } from './core'
const kinds = [
  [
    'admission',
    'binary',
    'Admission risk',
    'simple_classification',
    'Acute care',
    'Estimate admission risk within 30 days.',
  ],
  [
    'state',
    'multiclass',
    'Future care state',
    'simple_multiclass_classification',
    'Care pathways',
    'Classify the next observed care state.',
  ],
  [
    'utilization',
    'regression',
    'Future utilization',
    'simple_regression',
    'Operations',
    'Estimate utilization for planning.',
  ],
  [
    'temporal',
    'temporal',
    'Admission over time',
    'temporal_classification',
    'Acute care',
    'Evaluate admissions with patient separation and time cutoffs.',
  ],
] as const
export async function bootstrap(ctx: Context, a: Principal) {
  requireRole(a, '*', '*', 'administrator')
  ensure(ctx.mode === 'local', 'Synthetic bootstrap is local only.', 403)
  if ((await ctx.store.list('model', { limit: 1 })).length) return
  const { commit, entries } = await discover(ctx, { repository: reference })
  const config: Configuration = { profiles: [], models: [], pipelines: [], datasets: [], bindings: [] }
  const environments = ['dev', 'qa', 'prod']
  for (const [i, environment] of environments.entries()) {
    const { datasets } = await invoke<{ datasets: Record<string, Dataset> }>(ctx, 'prepare', { environment })
    const resources = (dedicated = false): Partial<Settings> => {
      const project = 'synthetic-' + (dedicated ? 'dedicated-' : '') + environment
      const root = join(ctx.root, 'outputs', environment, dedicated ? 'dedicated' : 'shared')
      return {
        project,
        region: 'us-central1',
        runner: 'trainer@' + project + '.iam.gserviceaccount.com',
        evaluator: 'evaluator@' + project + '.iam.gserviceaccount.com',
        submitter: 'submitter@' + project + '.iam.gserviceaccount.com',
        metadataStore: 'projects/' + project + '/locations/us-central1/metadataStores/default',
        artifactProject: dedicated ? 'synthetic-archive-' + environment : project,
        artifactRoot: join(root, 'archives'),
        pipelineRoot: join(root, 'jobs'),
        configRoot: join(root, 'config'),
        evaluationRoot: join(root, 'evaluation'),
        costCenter: dedicated ? 'planning' : 'research',
      }
    }
    config.profiles.push({
      revision: 0,
      id: environment,
      name: ['Dev', 'QA', 'Production'][i],
      destinations: environments.slice(i + 1, i + 2),
      settings: { ...resources(), budget: 3 + i },
    })
    for (const [model, kind, name, entry, owner, purpose] of kinds) {
      const d = datasets[kind],
        id = bindingId(model, environment)
      if (!i) {
        config.models.push({
          id: model,
          revision: 0,
          name,
          family: 'Synthetic care',
          owner,
          purpose,
          population: 'Synthetic repeated encounters',
          target: d.target,
          task: d.task,
          ...(d.task === 'binary' ? { horizon: 30 } : {}),
        })
        for (const entryPoint of entries.filter(
          (e) => e === entry || (entry.startsWith('simple') && e === entry.replace('simple', 'advanced')),
        )) {
          const pipeline: Pipeline = {
            id: entryPoint.replaceAll('_', '-'),
            revision: 0,
            adapter: 'healthpipe-v1',
            entryPoint,
            commit,
            repository: reference,
            task: d.task,
            split: d.split,
            name: entryPoint.replaceAll('_', ' '),
          }
          config.pipelines.push(pipeline)
        }
      }
      config.datasets.push({ ...d, model, id, revision: 0 })
      config.bindings.push({
        id,
        model,
        environment,
        profile: environment,
        revision: 0,
        settings: kind === 'regression' ? resources(true) : {},
        dataset: id,
        pipeline: entry.replaceAll('_', '-'),
        policy: {
          metric: kind === 'regression' ? 'rmse' : kind === 'multiclass' ? 'f1_macro' : 'roc_auc',
          quality: kind === 'regression' ? 50 : 0.2,
          direction: kind === 'regression' ? 'minimize' : 'maximize',
          margin: 0.005,
          relative: false,
          minRows: 30,
          requireCard: true,
          guardrails: [],
          approvals: i === 2 ? ['training', 'acceptance', 'handoff'] : i === 1 ? ['acceptance'] : [],
          approverRole: 'approver',
          separateDuties: false,
        },
        allowOverrides: kind === 'regression' ? ['budget', 'featureSet', 'timeoutSeconds']
          : ['budget', 'featureSet', 'timeoutSeconds', 'operatingRule'],
      })
    }
  }
  const preview = await reviewConfig(ctx, a, config)
  await reviewConfig(ctx, a, config, preview.hash)
}
