import { useState } from 'react'
import { ArrowRight } from 'lucide-react'
import { Button, Field } from '../components/ui'
import type { Binding, Model, Policy, Settings } from '../corporate'
import { ConfigEditor } from './ConfigEditor'
import { useBoard } from './context'
import { Badge, Dialog, Facts, Notice, Value } from './primitives'
import { labelFor, runtimeSettingsIssue, tasks } from './lifecycle'
import { href, type Scope } from './navigation'
import { PolicyEditor } from './PolicyEditor'
import { RuleEditor } from './OperatingRule'
import { bindingChoices, controls, draftPolicy, updateOverride, writableDestinations } from './bindingOptions'

type Props = { close: () => void; onSave: () => void }
type Target = { model: Model; environment: string; binding?: Binding }
type DestinationFormProps = Props & Target & { changeDestination?: () => void }
const overrides = [
  ['budget', 'Trial budget'],
  ['timeoutSeconds', 'Deadline'],
  ['featureSet', 'Feature selection'],
  ['operatingRule', 'Operating rule'],
] as const

function DestinationForm({
  model,
  environment,
  binding,
  changeDestination,
  close,
  onSave,
}: DestinationFormProps) {
  const { state } = useBoard()
  const scope = { model: model.id, environment }
  const [initial] = useState(binding)
  const [datasetId, selectDataset] = useState(binding?.dataset ?? '')
  const [pipelineId, selectPipeline] = useState(binding?.pipeline ?? '')
  const [settings, changeSettings] = useState<Partial<Settings>>(binding?.settings ?? {})
  const [allowOverrides, allow] = useState<Binding['allowOverrides']>(binding?.allowOverrides ?? [])
  const [policyStep, showPolicy] = useState(false)
  const [policy, setPolicy] = useState<Policy>(binding?.policy ?? draftPolicy(model.task))
  const [preview, setPreview] = useState<Binding>()
  const profile = state.profiles.find((p) => p.id === environment)!
  const { datasets, dataset, pipelines } = bindingChoices(state, model, environment, datasetId)
  const pipeline = pipelines.find((p) => p.id === pipelineId)
  const inherited = { ...state.defaults, ...profile.settings }
  const effective = { ...inherited, ...settings }
  const legacy = pipeline?.adapter === 'legacy-v1'
  const stale = binding?.revision !== initial?.revision
  const issue = pipeline && runtimeSettingsIssue(pipeline, effective)
  if (preview)
    return (
      <ConfigEditor
        initial={{ bindings: [preview] }}
        previewNow
        close={close}
        back={() => setPreview(undefined)}
        onSave={onSave}
      />
    )
  if (stale)
    return (
      <Dialog title="Binding changed" close={close}>
        <Notice tone="warn">
          Another administrator updated this binding. Close and reopen it to review the latest revision.
        </Notice>
      </Dialog>
    )
  if (policyStep && dataset && pipeline) {
    const draft: Binding = {
      id: model.id + '--' + environment,
      profile: profile.id,
      model: model.id,
      environment,
      revision: initial?.revision ?? 0,
      dataset: dataset.id,
      pipeline: pipeline.id,
      settings,
      allowOverrides,
      policy,
    }
    return (
      <PolicyEditor
        binding={draft}
        task={model.task}
        legacy={legacy}
        close={close}
        review={(next) => {
          setPolicy(next.policy)
          setPreview(next)
        }}
        back={(nextPolicy) => {
          setPolicy(nextPolicy)
          showPolicy(false)
        }}
      />
    )
  }
  return (
    <Dialog wide title={initial ? 'Edit binding' : 'Create binding'} close={close}>
      <form
        className="wb-stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (dataset && pipeline && !issue) showPolicy(true)
        }}
      >
        <div className="wb-between">
          <strong>
            {model.name} · {profile.name}
          </strong>
          <Badge>{initial ? 'Binding v' + initial.revision : 'New binding'}</Badge>
        </div>
        <p className="wb-caption">
          {tasks[model.task]} · Target {model.target} · {profile.name} profile v{profile.revision}
        </p>
        <div className="wb-columns">
          <Field label="Approved dataset">
            <select
              required
              value={dataset?.id ?? ''}
              onChange={(e) => {
                selectDataset(e.target.value)
                if (
                  !bindingChoices(state, model, environment, e.target.value).pipelines.some(
                    (p) => p.id === pipelineId,
                  )
                )
                  selectPipeline('')
              }}
            >
              <option value="" disabled>
                Choose a publication
              </option>
              {datasets.map((d) => (
                <option value={d.id} key={d.id}>
                  {d.id} · v{d.revision} · {d.split}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Training pipeline">
            <select
              required
              disabled={!dataset}
              value={pipeline?.id ?? ''}
              onChange={(e) => {
                selectPipeline(e.target.value)
                if (pipelines.find(p => p.id === e.target.value)?.adapter === 'legacy-v1') {
                  allow(current => current.filter(key => key !== 'operatingRule'))
                  changeSettings(current => {
                    const next = { ...current }
                    delete next.operatingRule
                    return next
                  })
                }
              }}
            >
              <option value="" disabled>
                {dataset ? 'Choose a compatible pipeline' : 'Select a publication first'}
              </option>
              {pipelines.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name} · v{p.revision} · {p.adapter}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {!datasets.length && (
          <Notice tone="warn">
            No approved publication matches this model, target and destination.{' '}
            <a href={href('data', scope)}>Register a dataset in Data</a>
          </Notice>
        )}
        {dataset && !pipelines.length && (
          <Notice tone="warn">
            No pipeline matches {dataset.task} with the {dataset.split} split.{' '}
            <a href={href('pipelines', scope)}>Check pipeline connections</a>
          </Notice>
        )}
        <Facts
          rows={[
            ['Execution project', <Value value={effective.project} label="execution project" />],
            ['Region', effective.region],
            ['Training identity', <Value value={effective.runner} label="training identity" />],
            ['Artifact location', <Value value={effective.artifactRoot} label="archive root" />],
            ['Artifact owner', effective.artifactProject],
            [
              'Shared capacity',
              String(effective.concurrency ?? 'Unspecified') + ' jobs per project and region',
            ],
          ]}
        />
        <h3>Model settings</h3>
        <p className="wb-caption">
          Leave a field blank to inherit its value. CPU and memory must match the compiled template. Preflight
          checks the actual template and inputs before training.
        </p>
        <div className="wb-form-grid">
          {controls.map(([key, label, min, max]) => (
            <Field
              key={key}
              label={label}
              help={
                'Inherit ' +
                (inherited[key] ?? 'unset') +
                ' from ' +
                (profile.settings[key] != null ? profile.name : 'platform defaults')
              }
            >
              <input
                type="number"
                step={1}
                min={min}
                max={max}
                placeholder={String(inherited[key] ?? '')}
                value={settings[key] ?? ''}
                onChange={(e) => changeSettings(updateOverride(settings, key, e.target.value))}
              />
            </Field>
          ))}
          <Field label="Feature selection" help="Only features approved in the publication can be used.">
            <select
              value={settings.featureSet ?? ''}
              onChange={(e) => {
                const next = { ...settings }
                if (e.target.value) next.featureSet = e.target.value as Settings['featureSet']
                else delete next.featureSet
                changeSettings(next)
              }}
            >
              <option value="">Inherit ({inherited.featureSet})</option>
              <option value="all">All allowed</option>
              <option value="partial">Partial</option>
              <option value="weak">Weak</option>
            </select>
          </Field>
        </div>
        {pipeline && !legacy && <RuleEditor task={model.task} inherited={inherited.operatingRule}
          value={settings.operatingRule} onChange={rule => {
            const next = { ...settings }
            if (rule) next.operatingRule = rule
            else delete next.operatingRule
            changeSettings(next)
          }} />}
        {!!issue && <Notice tone="warn">{issue}</Notice>}
        <fieldset>
          <legend>Contributors may override</legend>
          <div className="wb-actions">
            {overrides.filter(([key]) => key !== 'operatingRule' || (!legacy && model.task !== 'regression')).map(([key, label]) => (
              <label key={key} className="wb-inline">
                <input
                  type="checkbox"
                  checked={allowOverrides.includes(key)}
                  onChange={(e) =>
                    allow(
                      e.target.checked ? [...allowOverrides, key] : allowOverrides.filter((k) => k !== key),
                    )
                  }
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <p className="wb-caption">
          Other configured resources and routing overrides stay unchanged. The next step reviews the quality
          rule and approval gates.
        </p>
        <div className="wb-actions wb-end wb-dialog-actions">
          {changeDestination && <Button onClick={changeDestination}>Change destination</Button>}
          <Button onClick={close}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            icon={ArrowRight}
            disabled={!datasets.length || !!issue || (!!dataset && !pipelines.length)}
          >
            Quality and approvals
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

export function BindingEditor({ scope, close, onSave }: { scope: Scope } & Props) {
  const { state } = useBoard()
  const options = writableDestinations(state, scope)
  const [model, chooseModel] = useState(scope.model ?? '')
  const [environment, chooseEnvironment] = useState(scope.environment ?? '')
  const [selected, select] = useState(!!scope.model && !!scope.environment)
  const target = options.find((t) => t.model.id === model && t.environment === environment)
  if (selected && target)
    return (
      <DestinationForm
        key={model + '/' + environment}
        {...target}
        close={close}
        onSave={onSave}
        changeDestination={!scope.model || !scope.environment ? () => select(false) : undefined}
      />
    )
  return (
    <Dialog title="Configure binding" close={close}>
      <p>Choose the model and environment for this training configuration.</p>
      {!options.length && (
        <Notice tone="warn">
          A model, an environment profile and administrator access for both are required.
        </Notice>
      )}
      <Field label="Model">
        <select
          value={model}
          disabled={!!scope.model}
          onChange={(e) => {
            chooseModel(e.target.value)
            chooseEnvironment(scope.environment ?? '')
          }}
        >
          <option value="">Choose a model</option>
          {state.models
            .filter((m) => options.some((t) => t.model.id === m.id))
            .map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
        </select>
      </Field>
      <Field label="Destination environment">
        <select
          disabled={!model || !!scope.environment}
          value={environment}
          onChange={(e) => chooseEnvironment(e.target.value)}
        >
          <option value="">Choose an environment</option>
          {options
            .filter((t) => t.model.id === model)
            .map((t) => (
              <option key={t.environment} value={t.environment}>
                {labelFor(state, t.environment)} ·{' '}
                {t.binding ? 'Edit v' + t.binding.revision : 'Create binding'}
              </option>
            ))}
        </select>
      </Field>
      <div className="wb-actions wb-end wb-dialog-actions">
        <Button onClick={close}>Cancel</Button>
        <Button variant="primary" disabled={!target} icon={ArrowRight} onClick={() => select(true)}>
          Continue
        </Button>
      </div>
    </Dialog>
  )
}
