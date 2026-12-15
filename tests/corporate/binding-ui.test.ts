import assert from 'node:assert/strict'
import test from 'node:test'
import type { Binding, Dataset, Model, Pipeline, Profile, State } from '../../src/corporate'
import {
  bindingChoices,
  draftPolicy,
  matchesPublication,
  metricRule,
  policyIssue,
  updateOverride,
  writableDestinations,
} from '../../src/workbench/bindingOptions'
import { changedFields } from '../../src/workbench/configDiff'
import { runtimeSettingsIssue } from '../../src/workbench/lifecycle'
import { schemas } from '../../server/workbench/config'

const model: Model = {
  id: 'events',
  revision: 1,
  task: 'binary',
  target: 'event',
  name: 'Risk',
  owner: 'Pilot',
  purpose: 'Test registration',
}
const other = { ...model, id: 'other' }
const profile: Profile = {
  id: 'pilot',
  name: 'Pilot',
  destinations: [],
  revision: 5,
  settings: { budget: 3 },
}
const dataset = {
  id: 'events-input',
  model: model.id,
  environment: profile.id,
  target: 'event',
  task: 'binary',
  split: 'group',
} as Dataset
const native = {
  id: 'native',
  adapter: 'healthpipe-v1',
  task: model.task,
  split: 'group',
  entryPoint: 'simple_classification',
} as Pipeline
const legacy = { ...native, id: 'legacy', adapter: 'legacy-v1' as const, split: 'patient_time' }
const binding: Binding = {
  id: 'events--pilot',
  revision: 2,
  model: model.id,
  environment: profile.id,
  profile: profile.id,
  dataset: dataset.id,
  pipeline: native.id,
  settings: { project: 'dedicated-project', concurrency: 2 },
  policy: { ...draftPolicy('binary'), quality: 0.6 },
  allowOverrides: ['budget'],
}
const board: State = {
  mode: 'cloud',
  actor: 'tester',
  roles: [
    { model: model.id, environment: profile.id, role: 'administrator' },
    { model: '*', environment: '*', role: 'contributor' },
  ],
  models: [model, other],
  profiles: [profile, { ...profile, id: 'other' }],
  bindings: [binding],
  datasets: [
    dataset,
    { ...dataset, id: 'other', model: other.id },
    { ...dataset, id: 'elsewhere', environment: 'other' },
    { ...dataset, id: 'different-label', target: 'other' },
    { ...dataset, id: 'different-task', task: 'regression' },
  ],
  pipelines: [
    native,
    legacy,
    { ...native, id: 'wrong-split', split: 'time' },
    { ...native, id: 'wrong-task', task: 'regression' },
  ],
  defaults: { budget: 1, retries: 2 },
  runs: [],
  champions: [],
  sync: { pending: 0, quarantined: 0 },
  catalog: {
    project: 'central-project',
    dataset: 'lifecycle',
    queryProject: 'central-project',
    location: 'us-central1',
  },
}

test('administration options require a grant for each pair and include unbound destinations', () => {
  assert.deepEqual(writableDestinations(board), [{ model, environment: 'pilot', binding }])
  assert.deepEqual(writableDestinations(board, { environment: 'other' }), [])
  assert.deepEqual(writableDestinations(board, { model: other.id }), [])
  assert.equal(writableDestinations({ ...board, bindings: [] })[0].binding, undefined)
  assert.deepEqual(writableDestinations({ ...board, roles: [] }), [])
})

test('binding and training only offer compatible publications and actual legacy roles', () => {
  const choices = bindingChoices(board, model, profile.id, dataset.id)
  assert.deepEqual(choices.datasets, [dataset])
  assert.deepEqual(choices.pipelines, [native])
  assert.deepEqual(bindingChoices(board, model, profile.id, 'elsewhere').pipelines, [])
  assert.equal(matchesPublication({ ...legacy, split: 'group' }, dataset), false)
  assert.equal(matchesPublication(legacy, { ...dataset, split: 'patient_time' }), true)
  assert.equal(
    matchesPublication(
      { ...legacy, task: 'regression' },
      { ...dataset, task: 'regression', split: 'patient_time' },
    ),
    false,
  )
})

test('new thresholds are explicit, direction follows the selected metric and unfilled drafts cannot be committed', () => {
  for (const [task, metric] of [
    ['binary', 'roc_auc'],
    ['multiclass', 'f1_macro'],
    ['regression', 'rmse'],
  ] as const) {
    const policy = draftPolicy(task)
    assert.equal(policy.metric, metric)
    assert.ok(Number.isNaN(policy.quality))
    assert.equal(policy.requireCard, true)
    assert.equal(policy.separateDuties, true)
    assert.equal(policy.approverRole, 'approver')
    assert.equal(
      schemas.bindings.safeParse(JSON.parse(JSON.stringify({ ...binding, policy }))).success,
      false,
    )
  }
  assert.equal(metricRule('log_loss').direction, 'minimize')
  assert.equal(metricRule('r2').direction, 'maximize')
  assert.ok(Number.isNaN(metricRule('average_precision').quality))
  assert.match(policyIssue(binding.policy, true), /no model card/)
  assert.match(policyIssue({ ...binding.policy, requireCard: false, metric: 'recall' }, true), /ROC AUC/)
  assert.equal(policyIssue({ ...binding.policy, requireCard: false }, true), '')
  assert.equal(
    policyIssue({
      ...binding.policy,
      guardrails: [
        { metric: 'alert_rate', direction: 'minimize', quality: 0.15 },
        { metric: 'alert_rate', direction: 'maximize', quality: 0.05 },
      ],
    }),
    '',
  )
})

test('clearing an override preserves routing, restores inheritance and distinguishes an explicit zero', () => {
  const add = updateOverride(binding.settings, 'budget', '2')
  const reset = updateOverride(add, 'budget', '')
  assert.deepEqual(reset, binding.settings)
  assert.equal(add.budget, 2)
  assert.equal(binding.settings.budget, undefined)
  const disableRetries = updateOverride(reset, 'retries', '0')
  assert.equal(disableRetries.retries, 0)
  assert.deepEqual(changedFields(board, { bindings: [{ ...binding, settings: add }] }), [
    { field: 'bindings / events--pilot / settings / budget', previous: '3 (from Pilot)', next: '2' },
  ])
  assert.equal(
    changedFields(board, { bindings: [{ ...binding, settings: disableRetries }] })[0].previous,
    '2 (platform default)',
  )
  const updated = { ...board, bindings: [{ ...binding, settings: add }] }
  const patch = {
    profiles: [{ ...profile, settings: { budget: 4 } }],
    bindings: [{ ...binding, settings: reset }],
  }
  assert.equal(
    changedFields(updated, patch).find((c) => c.field.startsWith('bindings'))?.next,
    '4 (from Pilot)',
  )
  assert.deepEqual(changedFields(board, { bindings: [binding] }), [])
})

test('runtime budget diagnostics are shared between the configuration form and the launch review', () => {
  assert.match(runtimeSettingsIssue(legacy, { budget: 2, featureSet: 'all' }), /budget of 1/)
  assert.match(runtimeSettingsIssue(legacy, { budget: 1, featureSet: 'partial' }), /all approved/)
  assert.equal(runtimeSettingsIssue(legacy, { budget: 1, featureSet: 'all' }), '')
  assert.match(
    runtimeSettingsIssue({ ...native, entryPoint: 'advanced_classification' }, { budget: 2 }),
    /at least 3/,
  )
  assert.equal(runtimeSettingsIssue(native, { budget: 2 }), '')
})
