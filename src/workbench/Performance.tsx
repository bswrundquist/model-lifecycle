import { runEvidence } from '../wbExport'
import { BarChart3, GitCompareArrows, ListChecks, Trophy } from 'lucide-react'
import type { Comparison, Json, Receipt, Run } from '../corporate'
import { useBoard } from './context'
import { championExplanation, metricName, metricNames, missingRequiredCard, qualityResult, runLink, scoreFor, trialDescription } from './lifecycle'
import { href } from './navigation'
import { Badge, date, Facts, metric, Notice, Panel, readable, short, Value } from './primitives'
import { Thresholds } from './Thresholds'
import { SplitRoles } from './Data'
import { Diff, Export, PolicyFacts } from './ResourcesPanel'

const baselineNames = {
  champion: 'Champion at decision', previous: 'Previous comparable run', internal: 'Pipeline baseline', dummy: 'Pipeline dummy',
}
function records(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(v => v && typeof v === 'object') : []
}
function object(value: unknown): Json {
  return value && typeof value === 'object' ? value as Json : {}
}

function BaselineRow({ comparison: c, run }: { comparison: Comparison; run: Run }) {
  const { state } = useBoard()
  const original = (c.kind === 'champion' || c.kind === 'previous') ? state.runs.find(r => r.id === c.baselineId &&
    r.model === run.model && r.environment === run.environment) : undefined
  const tone = c.outcome === 'improved' ? 'good' : c.outcome === 'worse' ? 'bad' :
    c.outcome === 'improved but below margin' ? 'warn' : 'neutral'
  return <tr>
    <td>
      <strong>{c.kind === 'previous' && c.outcome === 'not comparable' ? 'Previous completed run' : baselineNames[c.kind]}</strong>
      {c.kind === 'champion' && !!run.decision?.incumbentRevision && <small>Revision {run.decision.incumbentRevision}</small>}
      {original ? <small><a href={href('run', runLink(original))}>{short(original.id)}</a></small> :
        c.baselineId && <small>{c.baselineId}</small>}
      {c.date && <small>{date(c.date)}</small>}
      {c.reevaluated && <small>Rescored on this cohort</small>}
    </td>
    <td data-column="Baseline">{c.baseline == null ? c.baselineId ? 'Undefined' : '—' : <Value label="baseline score" value={c.baseline} display={metric(c.baseline)} />}</td>
    <td data-column="Improvement">{c.improvement == null ? '—' : <>
      <Value label="improvement" value={c.improvement} display={metric(c.improvement, true)} />
      <small>{c.relative != null ? metric(c.relative * 100, true) + '% relative' : 'Relative change undefined'}</small>
    </>}</td>
    <td data-column="Raw delta">{c.rawDelta == null ? '—' : <Value label="raw delta" value={c.rawDelta} display={metric(c.rawDelta, true)} />}</td>
    <td data-column="Outcome">
      <Badge tone={tone}>{readable(c.outcome)}</Badge>
      <small>{c.comparable && c.outcome !== 'insufficient evidence' ? 'Same evaluation basis' : c.reason}</small>
    </td>
  </tr>
}

function Comparisons({ run, receipt }: { run: Run; receipt: Receipt }) {
  const { state } = useBoard()
  const decision = run.decision!
  const { policy, comparisons } = decision
  const primary = comparisons.find(c => c.kind === 'champion')
  const incumbent = state.runs.find(r => r.id === primary?.baselineId && r.environment === run.environment && r.model === run.model)
  const previousId = comparisons.find(c => c.kind === 'previous')?.baselineId
  const previous = state.runs.find(r => r.id === previousId &&
    r.environment === run.environment && r.model === run.model)
  const descriptor = metricNames[policy.metric]
  const maximize = policy.direction === 'maximize'
  const uncertainty = object(receipt.uncertainty)
  const interval = object(object(uncertainty.metrics)[policy.metric])
  const score = scoreFor(run)
  const undefinedReason = object(receipt.undefinedReasons)[policy.metric]
  const otherReasons = decision.reasons.filter(reason => reason !== primary?.reason)
    .map(reason => reason.replace(/^[a-z_0-9]+(?= must be)/, metricName))
  const recorded = run.evaluation === 'waiting' || (run.evaluation === 'blocked' && decision.eligible)
  const badge = recorded ? 'Previous decision' : run.evaluation === 'blocked' ? 'Comparison blocked' :
    decision.eligible ? missingRequiredCard(run) ? 'Passed at evaluation' : 'Eligible' : 'Ineligible'
  return <Panel className="wb-performance" title="Performance comparison" icon={GitCompareArrows} aside={
    <Badge tone={badge === 'Eligible' ? 'good' : 'warn'}>{badge}</Badge>}>
    <div className="wb-pad wb-stack">
      <div className="wb-meta wb-score-row">
        <div className="wb-stat"><strong>{score == null ? 'Undefined' :
          <Value mono={false} label="candidate score" value={score} display={metric(score)} />}</strong>{metricName(policy.metric)}</div>
        <Badge>{maximize ? 'Higher' : 'Lower'} is better</Badge>
        <span>{run.resolved.dataset.id} · v{run.resolved.dataset.revision}</span>
        <span>{receipt.basis.rows.toLocaleString()} test rows</span>
        {receipt.basis.patients != null && <span>{receipt.basis.patients.toLocaleString()} patients</span>}
        {receipt.basis.positives != null && <span>{receipt.basis.positives.toLocaleString()} positives</span>}
      </div>
      {recorded && <Notice tone="warn">This result is historical. Wait for the current evaluation before using it for a decision.</Notice>}
      {score == null && <Notice tone="warn">{typeof undefinedReason === 'string' ? undefinedReason :
        'The producer did not report a defined ' + metricName(policy.metric) + ' on this test cohort.'}</Notice>}
      <p>{championExplanation(decision, metric)} {decision.eligible ? 'The recorded gates passed.' : otherReasons.join(' ')}</p>
      {policy.guardrails.length > 0 && <ul className="wb-guardrails" aria-label="Secondary quality guardrails">
        {policy.guardrails.map((rule, i) => {
          const value = receipt.metrics[rule.metric]
          const result = qualityResult(rule, value)
          return <li key={i}><strong>{metricName(rule.metric)}</strong>
            {value != null && <Value label={rule.metric + ' guardrail score'} value={value} display={metric(value)} />}
            <span>{rule.direction === 'maximize' ? '≥' : '≤'} {rule.quality}</span>
            <Badge tone={result === 'Passed' ? 'good' : 'warn'}>{result}</Badge>
          </li>
        })}
      </ul>}
      {typeof interval.lower === 'number' && typeof interval.upper === 'number' && typeof uncertainty.confidence === 'number' &&
        <p className="wb-caption">Candidate {uncertainty.confidence * 100}% interval · {metric(interval.lower)} to {metric(interval.upper)} · {String(uncertainty.unit)} bootstrap · {String(interval.valid_replicates)} valid draws</p>}
    </div>
    <div className="wb-table" role="region" aria-label="Comparison evidence" tabIndex={0}>
      <table className="wb-compare">
        <thead><tr><th>Compared with</th><th>Baseline</th><th>Improvement</th><th>Raw delta</th><th>Outcome</th></tr></thead>
        <tbody>{comparisons.map(c => <BaselineRow key={c.kind} comparison={c} run={run} />)}</tbody>
      </table>
    </div>
    <div className="wb-pad wb-stack">
      <p className="wb-caption">Raw delta is candidate minus baseline. {maximize ?
        'Higher scores count as improvement.' : 'Improvement reverses this difference for a minimized metric.'}
        {' '}Only the champion comparison determines the improvement gate. Point estimates alone do not establish statistical significance.</p>
      <details>
        <summary>Metric definition and decision rule</summary>
        {descriptor && <p>{descriptor[1]} Units are {descriptor[2]}.</p>}
        {Array.isArray(receipt.basis.classOrder) && <p>Class order · {receipt.basis.classOrder.map(String).join(', ')}</p>}
        <PolicyFacts policy={policy} />
      </details>
      {incumbent && <Diff left={incumbent.resolved} right={run.resolved} leftName="Champion at decision" rightName="Candidate" />}
      {previous && previous.id !== incumbent?.id && <details><summary>Compare settings with the previous run</summary>
        <Diff left={previous.resolved} right={run.resolved} leftName="Previous run" rightName="Candidate" />
      </details>}
      <Export type="comparison" id={run.id} scope={run} title="Decision evidence and rules"
        value={runEvidence(run).comparison} />
    </div>
  </Panel>
}

function Scores({ receipt, run }: { receipt: Receipt; run: Run }) {
  const display = (name: string, v: number) => metricNames[name]?.[2] === 'rows'
    ? v.toLocaleString() : v > 1 && name === 'threshold' ? 'No alerts' : metric(v)
  const dummy = object(receipt.dummy)
  const hasDummy = !!Object.keys(dummy).length
  const reasons = object(receipt.undefinedReasons)
  return <details>
    <summary>All final metrics and pipeline baselines</summary>
    {receipt.task === 'binary' && receipt.internal?.threshold === 0.5 && dummy.threshold === 0.5 &&
      <p className="wb-caption">Both pipeline baselines alert at 0.5. The candidate uses its own frozen cutoff.
        Compare workload and error counts alongside ranking metrics.</p>}
    <div className="wb-table" tabIndex={0} role="region" aria-label="Final metric results"><table className="wb-scores">
      <thead><tr><th>Metric</th><th>Candidate</th><th>{receipt.internalName || 'Internal baseline'}</th>{hasDummy && <th>Pipeline dummy</th>}</tr></thead>
      <tbody>{Object.entries(receipt.metrics).map(([name, value]) => <tr key={name}>
        <th scope="row">{metricName(name)}</th>
        <td data-column="Candidate">{value == null ? <span>{String(reasons[name] ?? 'Undefined by producer')}</span> :
          <Value label={name} value={value} display={display(name, value)} />}</td>
        <td data-column={receipt.internalName || 'Internal baseline'}>{receipt.internal?.[name] == null ? '—' :
          <Value label={name + ' internal baseline'} value={receipt.internal[name]} display={display(name, receipt.internal[name])} />}</td>
        {hasDummy && <td data-column="Pipeline dummy">{typeof dummy[name] === 'number' ?
          <Value label={name + ' dummy baseline'} value={dummy[name]} display={display(name, dummy[name])} /> : '—'}</td>}
      </tr>)}</tbody>
    </table></div>
    <Export type="metrics" id={run.id} scope={run} title="Metric results, definitions and uncertainty"
      value={runEvidence(run).metrics} />
    {receipt.uncertainty != null && <p className="wb-caption">Producer intervals refer to the pipeline’s recorded estimates and comparators. They do not measure the difference against the app champion.</p>}
  </details>
}

export function Performance({ run }: { run: Run }) {
  const receipt = run.receipt
  if (!receipt) return null
  const trials = records(receipt.trials)
  const summary = object(receipt.trialSummary)
  const roles = records(object(receipt.split).roles ?? run.resolved.split.roles)
  const selected = receipt.selectedModel
  return <>
    {run.decision ? <Comparisons run={run} receipt={receipt} /> : <Panel className="wb-performance" title="Evaluation" icon={BarChart3}>
      <div className="wb-pad wb-stack">
        <div className="wb-stat"><strong>{metric(scoreFor(run))}</strong>{metricName(run.resolved.binding.policy.metric)}</div>
        <Notice tone="warn">{run.evaluation === 'blocked' ? 'Comparison is blocked. Review the latest worker observation and reevaluate.' :
          'Waiting for comparison evidence. No eligibility decision is available yet.'}</Notice>
      </div>
    </Panel>}
    <Thresholds run={run} />
    <Panel title="Selected model" icon={Trophy} aside={receipt.parity === true && <Badge tone="good">Fixture verified</Badge>}>
      <div className="wb-pad wb-stack">
        <Facts rows={[
          ['Estimator', selected.family], ['Model version', <Value label="model version" value={selected.id} />],
          ['Evaluation basis', <Value label="evaluation basis" value={receipt.basis.id} />],
          ['Selected trial', selected.trial == null ? 'Unavailable from this pipeline' :
            String(selected.trial) + (selected.role ? ' · ' + String(selected.role) : '')],
          ...(typeof selected.score === 'number' && typeof selected.metric === 'string' ?
            [['Development score', <><Value label="development score" value={selected.score} display={metric(selected.score)} /> {metricName(selected.metric)}</>]] as [string, React.ReactNode][] : []),
        ]} />
        {trials.length ? <details>
          <summary>Pipeline trial results · {trialDescription(trials, summary)}</summary>
          {summary.truncated === true && <Notice>Preview includes the winner. Find the complete trials file in the artifact inventory.</Notice>}
          <p className="wb-caption">Selection uses development data. Only Optuna trials count toward the search budget. The final test is separate.</p>
          <div className="wb-table" tabIndex={0} role="region" aria-label="Development trial results"><table className="wb-trials">
            <thead><tr><th>Trial</th><th>Family</th><th>Role</th><th>Selection metric</th><th>Status</th></tr></thead>
            <tbody>{trials.map((t, i) => <tr key={i}>
              <td data-column="Trial">{String(t.trial_id ?? '—')} {selected.trial != null && t.trial_id === selected.trial && <Badge tone="good">Selected</Badge>}</td>
              <td data-column="Family">{String(t.family ?? '—')}</td><td data-column="Role">{readable(String(t.role ?? '—'))}</td>
              <td data-column="Selection metric">{metricName(String(t.metric ?? ''))} {typeof t.score === 'number' ?
                <Value label={'trial ' + t.trial_id + ' score'} value={t.score} display={metric(t.score)} /> : '—'}</td>
              <td data-column="Status">{readable(String(t.status ?? '—'))}</td>
            </tr>)}</tbody>
          </table></div>
        </details> : <p className="wb-caption">Trial history unavailable from this pipeline.</p>}
        {Object.keys(object(selected.parameters)).length > 0 && <details>
          <summary>Selected estimator parameters</summary>
          <Facts rows={Object.entries(object(selected.parameters)).map(([key,value]) =>
            [key, <Value label={key} value={typeof value === 'string' ? value : JSON.stringify(value)} />])} />
        </details>}
        <Scores run={run} receipt={receipt} />
        <Export type="runtime" id={run.id} scope={run} title="Fitted model and runtime descriptor"
          value={runEvidence(run).runtime} />
      </div>
    </Panel>
    <Panel title="Evaluation data" icon={ListChecks} aside={<Badge>{readable(run.resolved.dataset.split)}</Badge>}>
      <div className="wb-pad wb-stack">
        <Facts rows={[
          ['Approved dataset', run.resolved.dataset.id + ' · v' + run.resolved.dataset.revision],
          ['Target', run.resolved.model.target],
          ['Observation identity', String(receipt.basis.observationKey ?? 'Recorded in the input manifest')],
          ['Population digest', <Value label="cohort digest" value={String(receipt.basis.cohortSha256 ?? receipt.basis.id)} />],
        ]} />
        {roles.length > 0 && <details>
          <summary>Frozen split roles and counts</summary>
          <SplitRoles split={{ roles }} />
        </details>}
        <Export type="evaluation" id={run.id} scope={run} title="Dataset, assignment and common basis"
          value={runEvidence(run).evaluation} />
      </div>
    </Panel>
  </>
}
