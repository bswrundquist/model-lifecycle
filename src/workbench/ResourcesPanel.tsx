import { useMemo, type ReactNode } from 'react'
import { Settings2 } from 'lucide-react'
import type { Policy, RequestSpec, Resolved, Settings } from '../corporate'
import { evidence, executionManifest } from '../wbExport'
import { declaredRule, describeRule } from '../operatingRules'
import { useBoard } from './context'
import { metricName } from './lifecycle'
import { href, type Scope } from './navigation'
import { Badge, Facts, JsonActions, JsonDetails, Panel, readable, Value } from './primitives'

export function filename(type: string, id: string, scope: Scope = {}) {
  return [scope.model, scope.environment, type, id, 'v1'].filter(Boolean).join('-').replace(/[^\p{L}\p{N}_.-]/gu, '-') + '.json'
}

export function Export({ type, id, scope, title, value }: {
  type: string; id: string; scope?: Scope; value: unknown; title?: string
}) {
  const json = JSON.stringify(value)
  const record = useMemo(() => evidence(type, id, JSON.parse(json)), [type, id, json])
  const file = filename(type, id, scope)
  return title ? <JsonDetails title={title} filename={file} value={record} /> :
    <JsonActions filename={file} value={record} />
}

export function PolicyFacts({ policy }: { policy: Policy }) {
  const margin = policy.relative ? (policy.margin * 100) + '%' : String(policy.margin)
  return <Facts rows={[
    ['Primary metric', metricName(policy.metric) + ' · ' + (policy.direction === 'maximize' ? 'higher' : 'lower') + ' is better'],
    ['Required quality', (policy.direction === 'maximize' ? 'At least ' : 'At most ') + policy.quality],
    ['Minimum improvement', margin + (policy.relative ? ' relative' : ' absolute') + ' when a champion exists'],
    ['Test support', policy.minRows + ' rows or more'],
    ['Model card', policy.requireCard ? 'Verified card required' : 'Optional'],
    ['Guardrails', policy.guardrails.length ? policy.guardrails.map(g =>
      metricName(g.metric) + (g.direction === 'maximize' ? ' ≥ ' : ' ≤ ') + g.quality).join(' · ') : 'None configured'],
    ['Approval gates', policy.approvals.map(readable).join(' · ') || 'None required'],
    ['Approval role', policy.approvals.length ? readable(policy.approverRole) + (policy.separateDuties ? ' · separate reviewer required' : '') : 'Not applicable'],
  ]} />
}

const fields: Record<keyof Settings, string> = {
  project: 'Execution GCP project', region: 'Vertex region', runner: 'Training identity', evaluator: 'Evaluator',
  submitter: 'Submitter', metadataStore: 'Metadata store', artifactProject: 'Artifact owner project',
  pipelineProject: 'Pipeline storage project', configProject: 'Configuration storage project',
  evaluationProject: 'Evaluation storage project', artifactRoot: 'Archive root', pipelineRoot: 'Pipeline root', configRoot: 'Configuration root',
  evaluationRoot: 'Evaluation root', network: 'Network', encryptionKey: 'Encryption key',
  costCenter: 'Cost allocation label', budget: 'Trial budget', cpu: 'Training CPU', memory: 'Memory (GiB)',
  concurrency: 'Shared concurrent jobs', timeoutSeconds: 'Deadline (seconds)', retries: 'Retry limit',
  featureSet: 'Feature selection', operatingRule: 'Operating rule',
}
const keys = Object.keys(fields) as (keyof Settings)[]
const sources: Record<string, string> = {
  platform: 'Platform default', profile: 'Environment profile', binding: 'Model binding', request: 'Run override',
}

export function Diff({ left, right, leftName, rightName }: {
  left: Resolved; right: Resolved; leftName: string; rightName: string
}) {
  const values = (r: Resolved) => ({
    'Target': r.model.target, 'Dataset': r.dataset.id, 'Population fingerprint': r.dataset.fingerprint,
    'Manifest': r.dataset.inputManifest, 'Split': r.dataset.split,
    'Feature allowlist': r.dataset.features.join(', '), 'Pipeline': r.pipeline.entryPoint,
    'Source commit': r.pipeline.commit, 'Compiled digest': r.template.sha256, 'Adapter': r.pipeline.adapter,
    ...Object.fromEntries(keys.map(key => [fields[key], key === 'operatingRule'
      ? describeRule(declaredRule(r.model.task, r.config)) : r.settings[key]])),
    'Decision policy': JSON.stringify(r.binding.policy),
  })
  const a: Record<string, unknown> = values(left)
  const b: Record<string, unknown> = values(right)
  const changed = Object.keys(a).filter(key => a[key] !== b[key])
  return <details className="wb-diff">
    <summary>Configuration and data changes ({changed.length})</summary>
    {changed.length ? <div className="wb-table"><table className="wb-diff-table">
      <thead><tr><th>Field</th><th>{leftName}</th><th>{rightName}</th></tr></thead>
      <tbody>{changed.map(key => <tr key={key}>
        <th scope="row">{key}</th>
        {[a, b].map((v, i) => <td key={i} data-column={i ? rightName : leftName}>{v[key] == null ? 'Not set' : <Value value={String(v[key])} label={key} />}</td>)}
      </tr>)}</tbody>
    </table></div> : <p>The recorded resources, pipeline, policy and input settings match.</p>}
  </details>
}

export function ResourcesPanel({ resolved, spec, id, expanded = false }: {
  resolved?: Resolved; spec?: RequestSpec; id?: string; expanded?: boolean
}) {
  const board = useBoard()
  const { state } = board
  const model = resolved?.model ?? board.model
  const binding = resolved?.binding ?? board.binding
  const profile = resolved?.profile ?? board.profile
  const catalog = resolved?.catalog ?? state.catalog
  const pipeline = resolved?.pipeline ?? state.pipelines.find(p => p.id === binding?.pipeline)
  const dataset = resolved?.dataset ?? state.datasets.find(d => d.id === binding?.dataset)
  if (!model || !binding || !profile) return null
  const scope = { model: model.id, environment: profile.id }
  const settings = resolved?.settings ?? { ...state.defaults, ...profile.settings, ...binding.settings }
  const origin = (key: keyof Settings) => resolved?.origins[key] ??
    (binding.settings[key] != null ? 'binding' : profile.settings[key] != null ? 'profile' : 'platform')
  const recordId = id ?? binding.id
  const row = (title: string, value?: string | number): [string, ReactNode] =>
    [title, <Value value={value} label={title} />]
  return <Panel icon={Settings2} title="Resources and configuration"
    aside={resolved ? <Badge tone="info">Frozen for this run</Badge> :
      board.route.page === 'resources' ? <Badge>Current binding</Badge> :
        <a href={href('resources', scope)}>Open settings</a>}>
    <div className="wb-pad wb-stack">
      <div className="wb-columns">
        <Facts rows={[
          row('Model', model.id), row('Environment', profile.id),
          row('GCP project', settings.project), row('Region', settings.region), row('Runtime identity', settings.runner),
        ]} />
        <Facts rows={[
          row('Approved input', dataset?.id), row('Artifact owner', settings.artifactProject),
          row('Archive', resolved?.archiveUri ?? settings.artifactRoot),
          ['Profile / binding', profile.name + ' v' + profile.revision + ' · ' + binding.id + ' v' + binding.revision],
        ]} />
      </div>
      {state.mode === 'local' && <p className="wb-caption">The template pins Vertex CPU and memory. Local notebook execution uses host resources without Vertex container enforcement.</p>}
      <details open={expanded}>
        <summary>Effective settings and inheritance</summary>
        <p className="wb-caption">The execution project sets the billing and regional quota scope. Cost labels allocate usage within reporting. Storage projects own their respective buckets. Shared roots use the archive owner unless a separate owner is specified.</p>
        <div className="wb-table"><table className="wb-origins">
          <thead><tr><th>Setting</th><th>Effective value</th><th>Source</th></tr></thead>
          <tbody>{keys.filter(key => settings[key] != null).map(key => <tr key={key}>
            <th scope="row">{fields[key]}</th>
            <td data-column="Effective value"><Value value={key === 'operatingRule' ? describeRule(settings[key]) : settings[key]} label={fields[key]} /></td>
            <td data-column="Source">{sources[origin(key)] ?? origin(key)}</td>
          </tr>)}</tbody>
        </table></div>
        <p className="wb-caption">Inherited settings follow platform, environment, binding and permitted run overrides in that order.</p>
      </details>
      <details>
        <summary>Pipeline, input and catalog pins</summary>
        <Facts rows={[
          row('Binding ID', binding.id), row('Profile ID', profile.id), row('Pipeline', pipeline?.id),
          row('Adapter', pipeline?.adapter), row('Repository', pipeline?.repository), row('Source commit', pipeline?.commit),
          row('Entry point', pipeline?.entryPoint), row('Template', String(resolved?.template.uri ?? pipeline?.templateUri ?? 'Resolved during preflight')),
          row('Template SHA-256', String(resolved?.template.sha256 ?? pipeline?.templateSha256 ?? 'Resolved during preflight')),
          row('Training image', pipeline?.trainImage), row('Renderer image', pipeline?.renderImage),
          row('Data owner', dataset?.owner), row('Data project', dataset?.dataProject),
          row('Input manifest', dataset?.inputManifest), row('Manifest digest', dataset?.manifestSha256),
          row('Dataset fingerprint', dataset?.fingerprint), row('Split strategy', dataset?.split),
          row('Data contract', dataset?.contractVersion), row('Sensitivity', dataset?.sensitivity),
          row('Catalog project', catalog.project), row('Catalog dataset', catalog.dataset), row('Catalog location', catalog.location),
          row('Query job project', catalog.queryProject),
          ...(resolved ? [
            row('Effective hash', resolved.hash), row('Configuration object', resolved.configUri),
            row('Configuration digest', resolved.configSha256), row('Job ID', resolved.job),
          ] : []),
        ]} />
      </details>
      {spec && <Export scope={scope} type="requested" id={recordId} value={spec} title="Requested settings" />}
      {resolved && <Export scope={scope} type="resolved" id={recordId} value={resolved} title="Immutable configuration" />}
      {resolved && <Export scope={scope} type="execution" id={recordId}
        value={executionManifest(resolved, state.runs.find(r => r.id === recordId && r.resolved.hash === resolved.hash))}
        title="Execution manifest" />}
      {!resolved && <Export scope={scope} type="configuration" id={recordId}
        value={{ models: [model], profiles: [profile], bindings: [binding], pipelines: pipeline ? [pipeline] : [], datasets: dataset ? [dataset] : [] }}
        title="Editable configuration" />}
    </div>
  </Panel>
}
