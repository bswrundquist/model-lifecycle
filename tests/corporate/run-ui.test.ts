import test from 'node:test'
import assert from 'node:assert/strict'
import type { Binding, Decision, Pipeline, Policy, Review, Run, State } from '../../src/corporate'
import {
  approvalStatus, championExplanation, decisionState, needsDecision, qualityResult, relatedRetraining, reviewChange, settingsIssue, summarize, trialDescription,
} from '../../src/workbench/lifecycle'

// Small presentation fixtures only. No training or wire-contract integration.
test('prior destination requests surface active work and preserve the accepted result after a failed attempt', () => {
  const source = {model:'risk', environment:'dev', id:'source'} as Run
  const winner = {model:'risk', environment:'qa',request:{sourceRunId:'source'}, execution:'succeeded',
    id:'winner',createdAt:'2026-01-01'} as Run
  const failure = {...winner,execution:'failed' as const,id:'later',createdAt:'2026-01-02'}
  const state = {
    runs:[failure,{...failure,id:'other',model:'utilization'},winner],
    champions:[{model:'risk',environment:'qa',runId:winner.id,revision:1}],
  } as State
  assert.equal(relatedRetraining(state,source,'qa'),winner)
  assert.equal(relatedRetraining(state,source,'prod'),undefined)
  assert.equal(relatedRetraining(state,{...source,id:'different'},'qa'),undefined)
  const active = {...failure,execution:'running' as const,id:'in-progress',createdAt:'2026-01-03'}
  state.runs.push(active)
  assert.equal(relatedRetraining(state,source,'qa'),active)
  assert.equal(state.runs[0],failure)
})
test('fixed baseline fits do not count against the declared search budget', () => {
  const rows = ['comparator', 'untuned baseline', 'Optuna', 'Optuna'].map(role => ({role}))
  assert.equal(trialDescription(rows,{requested:2,total:4}), '2 search trials · 2 baseline fits')
  assert.equal(trialDescription(rows,{requested:100,total:102,truncated:true}), 'Showing 4 of 102 fits · Search budget 100')
  assert.equal(trialDescription([{role:'external'}],{}),'1 fit')
})
const policy: Policy = {
  metric: 'mae', direction: 'minimize', margin: 0.05, quality: 0.25, relative: false,
  minRows: 50, requireCard: true, guardrails: [], approvals: ['acceptance', 'handoff'],
  approverRole: 'approver', separateDuties: true,
}
const binding: Binding = {
  id: 'visits--qa', model: 'visits', environment: 'qa', profile: 'qa', revision: 1, policy,
  dataset: 'approved', pipeline: 'native', settings: {}, allowOverrides: ['budget'],
}
const pipeline = { id: 'native', revision: 2, adapter: 'healthpipe-v1', entryPoint: 'advanced_regression' } as Pipeline
const scope = { model: 'visits', environment: 'qa' }
function sample() {
  const model = { id: 'visits', revision: 1 }
  const profile = { id: 'qa', revision: 1 }
  const dataset = { id: 'approved', revision: 1 }
  const run = {
    ...scope, id: 'run-1', ingestion: 'verified', execution: 'succeeded', card: 'verified',
    receipt: {}, approvals: [], evaluation: 'eligible',
    resolved: { model, profile, dataset, binding, pipeline, hash: 'request' },
    decision: { policy, eligible: true, incumbentRevision: 0, hash: 'selection' },
  } as unknown as Run
  const state = {
    roles: [{ ...scope, role: 'contributor' }], models: [model], profiles: [profile],
    datasets: [dataset], bindings: [binding], pipelines: [pipeline], champions: [], runs: [run],
  } as unknown as State
  const review: Review = { request: scope, resolved: run.resolved, ready: true, checks: [], runId: run.id }
  return { run, state, review }
}

test('review detects destination revisions but retains the original pipeline on a pinned promotion', () => {
  const { state, review, run } = sample()
  assert.equal(reviewChange(state, review), '')
  state.pipelines = [{ ...pipeline, revision: 3 }]
  assert.match(reviewChange(state, review), /Pipeline native changed from v2 to v3/)
  const source = {
    ...run, id: 'earlier', environment: 'dev',
    accepted: { id: 'visits--dev', revision: 1, actor: 'reviewer', at: '', model: 'visits', environment: 'dev', runId: 'earlier' },
  }
  state.runs.push(source)
  state.profiles.push({ id: 'dev', revision: 2, name: 'Dev', destinations: ['qa'], settings: {} })
  review.request = { ...scope, sourceRunId: source.id }
  assert.equal(reviewChange(state, review), '')
  source.card = 'altered'
  assert.match(reviewChange(state, review), /source card/)
  source.card = 'verified'
  state.profiles[1].destinations = []
  assert.match(reviewChange(state, review), /path/)
  state.datasets = [{ ...state.datasets[0], revision: 2 }]
  assert.match(reviewChange(state, review), /Dataset approved changed/)
  assert.equal(review.resolved!.dataset.revision, 1)
})

test('inherited advanced budgets, forbidden old overrides and legacy switches require explicit resolution', () => {
  const settings = { budget: 2, featureSet: 'all' as const }
  assert.match(settingsIssue(binding, pipeline, settings, {}), /3 trials/)
  assert.equal(settingsIssue(binding, pipeline, settings, { budget: 3 }), '')
  assert.match(settingsIssue(binding, pipeline, settings, { budget: 3, timeoutSeconds: 60 }), /timeoutSeconds/)
  const legacy = { ...pipeline, adapter: 'legacy-v1' as const }
  assert.match(settingsIssue(binding, legacy, settings, {}), /card/)
  const compatible = { ...binding, policy: { ...policy, requireCard: false } }
  assert.match(settingsIssue(compatible, legacy, settings, { budget: 3 }), /budget of 1/)
  assert.equal(settingsIssue(compatible, legacy, settings, { budget: 1, featureSet: undefined }), '')
})

test('an eligible candidate loses action availability during repair, policy drift and a concurrent acceptance', () => {
  const { state, run } = sample()
  assert.equal(decisionState(state, run).blocked, false)
  assert.ok(needsDecision(run))
  run.repairStatus = 'queued'
  assert.equal(needsDecision(run), false)
  assert.ok(decisionState(state, run).blocked)
  assert.equal(decisionState(state, run).canReconcile, false)
  assert.equal(summarize(run).label, 'Rendering card')
  run.repairStatus = 'ready'
  state.bindings = [{ ...binding, revision: 2, policy: { ...policy, margin: 0.2 } }]
  assert.ok(decisionState(state, run).policyChanged)
  assert.ok(decisionState(state, run).blocked)
  state.bindings = [{ ...binding, revision: 3, settings: { budget: 9 } }]
  assert.equal(decisionState(state, run).blocked, false)
  state.champions.push({ ...scope, id: binding.id, runId: 'competing', revision: 1, actor: 'user', at: '' })
  assert.ok(decisionState(state, run).stale)
  assert.ok(decisionState(state, run).canReconcile)
})

test('rejected and delayed handoff reviews preserve the previous acceptance without enabling issuance', () => {
  const { state, run } = sample()
  run.accepted = { ...scope, id: binding.id, runId: run.id, revision: 1, actor: 'user', at: '' }
  state.champions.push(run.accepted)
  run.approvals.push({ gate: 'handoff', context: 'selection', approved: false, actor: 'reviewer', at: '', role: 'approver', reason: 'Review' })
  assert.equal(summarize(run).label, 'Handoff rejected')
  assert.equal(approvalStatus(run), 'Rejected for handoff')
  assert.ok(decisionState(state, run).blocked)
  run.pendingGate = 'handoff'
  assert.equal(decisionState(state, run).blocked, false)
  run.pendingGate = undefined
  run.evaluation = 'waiting'
  assert.equal(summarize(run).label, 'Evaluation pending')
  assert.equal(decisionState(state, run).canReconcile, false)
  assert.ok(decisionState(state, run).blocked)
  run.evaluation = 'blocked'
  run.decision = { ...run.decision!, hash: 'later' }
  assert.equal(approvalStatus(run), 'Historical only')
  assert.equal(summarize(run).label, 'Comparison blocked')
  assert.ok(decisionState(state, run).canReconcile)
  state.champions = [{ ...run.accepted, runId: 'new', revision: 2 }]
  assert.equal(decisionState(state, run).canReconcile, false)
  run.handoff = { id: 'historic' }
  assert.equal(summarize(run).label, 'Handoff created')
})

test('pretraining review checks policy before a decision exists', () => {
  const { state, run } = sample()
  run.decision = run.receipt = undefined
  run.ingestion = run.evaluation = 'waiting'
  run.pendingGate = 'training'
  assert.equal(decisionState(state, run).blocked, false)
  state.bindings = [{ ...binding, policy: { ...policy, separateDuties: false } }]
  assert.ok(decisionState(state, run).blocked)
  assert.equal(decisionState(state, run).canReconcile, false)
})

test('comparison copy follows recorded gains and null reasons, even near a rounded cutoff', () => {
  const result = (change: number | null, relative: boolean, revision = 2) => championExplanation({
    policy: { ...policy, relative }, incumbentRevision: revision, comparisons: [{
      kind: 'champion', improvement: change, relative: null, comparable: change !== null,
      outcome: 'improved but below margin', reason: 'Incompatible populations.',
    }],
  } as Decision, n => n.toFixed(3))
  assert.match(result(0.012, false), /0.012 better.*below the required 0.05 absolute/)
  assert.match(result(0.012, true), /requires a positive baseline/)
  assert.match(result(null, false), /Incompatible populations/)
  assert.match(result(null, false, 0), /No incumbent/)
  assert.equal(qualityResult(policy, null), 'Undefined')
  assert.equal(qualityResult(policy, 0.25), 'Passed')
  assert.equal(qualityResult(policy, 0.250000001), 'Failed')
  assert.equal(qualityResult({ ...policy, direction: 'maximize' }, 0.250000001), 'Passed')
})

test('approval status distinguishes an optional policy from an outstanding review', () => {
  const { run } = sample()
  assert.equal(approvalStatus(run), 'None recorded')
  run.decision = { ...run.decision!, policy: { ...policy, approvals: [] } }
  assert.equal(approvalStatus(run), 'Not required')
  run.pendingGate = 'acceptance'
  assert.equal(approvalStatus(run), 'acceptance pending')
})
