import { useEffect, useRef, useState } from 'react'
import { ArrowRight, BadgeCheck, SlidersHorizontal } from 'lucide-react'
import type { MetricInspection } from '../../server/workbench/metricInspection'
import type { Run } from '../corporate'
import { Button, Field } from '../components/ui'
import {
  declaredRule,
  describeRule,
  encodeConstraint,
  frozenComparator,
  optionKey,
  policyTitles,
  selectedResult,
  type AdjustableRule,
  type OperatingRule,
  type RuleName,
} from '../operatingRules'
import { RuleEditor, ruleFor } from './OperatingRule'
import { request } from './api'
import { useBoard } from './context'
import { allowed, runLink } from './lifecycle'
import { href } from './navigation'
import { Badge, date, Dialog, metric, Notice, Panel, short, Value } from './primitives'
import { Export } from './ResourcesPanel'
import './thresholds.css'

type Option = MetricInspection['options'][number]

function cutoff(value: number) {
  return value > 1 ? 'No alerts' : String(value)
}

function percent(value: number | null) {
  return value == null ? 'Undefined' : (value * 100).toFixed(1) + '%'
}

function Stat({ name, value, rate }: { name: string; value: number | null; rate?: boolean }) {
  return (
    <div>
      <small>{name}</small>
      <strong>
        {value == null ? (
          'Undefined'
        ) : (
          <Value
            mono={false}
            label={name}
            value={value}
            display={rate ? percent(value) : value.toLocaleString()}
          />
        )}
      </strong>
    </div>
  )
}

function optionTitle(option: Option, run: Run, report: MetricInspection) {
  if (option.name === 'preview' && report.previewRule) return 'Preview · ' + describeRule(report.previewRule)
  if (option.name === 'preview') return 'Custom cutoff'
  if (option.name === 'argmax') return 'Review below ' + option.cutoff
  const name = option.name as RuleName
  return Object.hasOwn(policyTitles, name) ? describeRule(ruleFor(name, run)) : option.name
}

const binaryColumns = [
  ['alert_rate', 'Alert rate'],
  ['precision', 'Precision'],
  ['recall', 'Recall'],
  ['fp', 'False alerts'],
  ['fn', 'Missed'],
  ['expected_cost', 'Cost / row'],
] as const
const multiColumns = [
  ['coverage', 'Coverage'],
  ['accuracy_on_accepted', 'Accepted accuracy'],
  ['accepted_count', 'Accepted'],
  ['review_count', 'For review'],
] as const

function difference(next: number, previous: number, title: string) {
  const change = next - previous
  return (
    (change ? Math.abs(change).toLocaleString() + (change > 0 ? ' more ' : ' fewer ') : 'no change in ') +
    title
  )
}

function FrozenComparison({ run }: { run: Run }) {
  const { state } = useBoard()
  const champion = frozenComparator(run, state.runs, 'champion')
  const previous = frozenComparator(run, state.runs, 'previous')
  const basis = champion || previous
  if (!basis || !run.receipt) return null
  const binary = run.resolved.model.task === 'binary'
  const current = run.receipt.metrics
  const identity = (id: string) => (
    <span title={id}>
      <span className="wb-wide-id">{short(id)}</span>
      <span className="wb-compact-id">…{id.slice(-6)}</span>
    </span>
  )
  const change = (key: string, label: string) => difference(current[key]!, basis.metrics[key]!, label)
  const columns = [
    ...(champion ? [{ name: 'Champion', ...champion }] : []),
    ...(previous && previous.run.id !== champion?.run.id ? [{ name: 'Previous', ...previous }] : []),
    { name: 'This run', run, metrics: current },
  ]
  const rows = binary
    ? [
        ['threshold', 'Cutoff'],
        ['alert_count', 'Alerts'],
        ['fp', 'False alerts'],
        ['fn', 'Misses'],
        ['precision', 'Precision'],
        ['recall', 'Recall'],
      ]
    : [
        ['min_confidence', 'Cutoff'],
        ['accepted_count', 'Accepted'],
        ['review_count', 'For review'],
        ['coverage', 'Coverage'],
        ['accuracy_on_accepted', 'Accepted accuracy'],
      ]
  return (
    <div className="wb-frozen">
      <p>
        Compared with the {champion ? 'champion at decision' : 'previous comparable run'}, this run had{' '}
        <strong>
          {binary
            ? change('alert_count', 'alerts') +
              ', ' +
              change('fp', 'false alerts') +
              ' and ' +
              change('fn', 'misses')
            : change('review_count', 'predictions for review')}
        </strong>
        .
      </p>
      <details>
        <summary>Compare frozen cutoffs on the same test rows</summary>
        <div className="wb-table" role="region" aria-label="Frozen cutoff results" tabIndex={0}>
          <table aria-label="Recorded test results at each fitted cutoff">
            <thead>
              <tr>
                <th scope="col">Measure</th>
                {columns.map((c) => (
                  <th key={c.run.id} scope="col">
                    {c.name}
                    <small>
                      {c.run.id !== run.id ? (
                        <a href={href('run', runLink(c.run))}>{identity(c.run.id)}</a>
                      ) : (
                        identity(c.run.id)
                      )}
                    </small>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(([key, label]) => (
                <tr key={key}>
                  <th scope="row">{label}</th>
                  {columns.map((c) => {
                    const value = c.metrics[key]
                    const display =
                      value == null
                        ? null
                        : label === 'Cutoff'
                          ? metric(value)
                          : key.endsWith('_count') || ['fp', 'fn'].includes(key)
                            ? value.toLocaleString()
                            : percent(value)
                    return (
                      <td key={c.run.id}>
                        {display == null ? (
                          'Undefined'
                        ) : (
                          <Value label={c.name + ' ' + label} value={value} display={display} mono={false} />
                        )}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="wb-caption">
          Each model used its own frozen rule. The table describes observed differences across runs.
          {champion?.run.id &&
            champion.run.id === previous?.run.id &&
            ' The champion was also the previous comparable run.'}
        </p>
      </details>
    </div>
  )
}

function prices(report: MetricInspection, run: Run) {
  if (report.development?.pricing) return report.development.pricing
  const native = run.resolved.config.thresholds as { fp_cost: number; fn_cost: number }
  return report.previewRule?.deployment === 'min_cost' ? report.previewRule : native
}

function AlertConstraint({
  run,
  busy,
  initial,
  compare,
}: {
  run: Run
  busy: boolean
  initial?: AdjustableRule
  compare: (rule: AdjustableRule) => void
}) {
  const [draft, change] = useState<OperatingRule | undefined>(
    () => initial ?? ruleFor('recall_at_max_alert_rate', run),
  )
  const invalid = !draft || ('fp_cost' in draft && !draft.fp_cost && !draft.fn_cost)
  return (
    <details className="wb-adjustable-preview" open={initial ? true : undefined}>
      <summary>Try an alert limit, error costs or a performance constraint</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (busy || invalid) return
          compare(draft as AdjustableRule)
        }}
      >
        <fieldset disabled={busy} className="wb-stack">
          <RuleEditor task="binary" value={draft} onChange={change} preview={run} />
          <div className="wb-actions">
            <Button type="submit" disabled={busy || invalid}>
              Calculate rule
            </Button>
            <span className="wb-caption">
              Uses the same development scores. A new fit selects its own cutoff.
            </span>
          </div>
        </fieldset>
      </form>
    </details>
  )
}

function OptionTable({
  report,
  run,
  picked,
  pick,
}: {
  report: MetricInspection
  run: Run
  picked?: Option
  pick: (next: Option) => void
}) {
  const binary = report.task === 'binary'
  const options = [...report.options].sort(
    (a, b) =>
      Number(b.name === 'preview') - Number(a.name === 'preview') || Number(b.selected) - Number(a.selected),
  )
  const columns = binary ? binaryColumns : multiColumns
  return (
    <div className="wb-table wb-options" role="region" aria-label="Development results" tabIndex={0}>
      <table aria-label="Threshold split results">
        <thead>
          <tr>
            <th scope="col">Rule</th>
            <th scope="col">Cutoff</th>
            {columns.map(([key, title]) => (
              <th scope="col" key={key}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {options.map((option) => {
            const title = optionTitle(option, run, report)
            const id = optionKey(option)
            return (
              <tr key={id} className={picked === option ? 'wb-picked' : ''}>
                <th scope="row">
                  <label>
                    <input
                      type="radio"
                      name="operating-rule"
                      checked={picked === option}
                      disabled={!option.metrics}
                      onChange={() => pick(option)}
                    />
                    <span>
                      {title}
                      {option.selected && <Badge tone="info">Fitted rule</Badge>}
                    </span>
                  </label>
                </th>
                <td data-column="Cutoff">
                  {option.cutoff == null ? (
                    'Infeasible'
                  ) : (
                    <Value
                      label={title + ' cutoff'}
                      value={option.cutoff}
                      display={option.cutoff > 1 ? 'None' : metric(option.cutoff)}
                    />
                  )}
                </td>
                {option.metrics ? (
                  columns.map(([key, label]) => {
                    const rates = binary && key === 'expected_cost' ? prices(report, run) : null
                    const v = rates
                      ? (report.development?.pricing?.perRow[id] ??
                        (option.metrics!.fp! * rates.fp_cost + option.metrics!.fn! * rates.fn_cost) /
                          report.selectionRows)
                      : option.metrics![key]
                    const count = ['fp', 'fn', 'review_count', 'accepted_count'].includes(key)
                    const rate = !count && key !== 'expected_cost'
                    return (
                      <td key={key} data-column={label}>
                        {v == null ? (
                          <span className="wb-muted">Undefined</span>
                        ) : (
                          <span title={String(v)}>
                            {count ? v.toLocaleString() : rate ? percent(v) : metric(v)}
                            {rate && (
                              <span className="wb-rate" aria-hidden="true">
                                <span style={{ width: v * 100 + '%' }} />
                              </span>
                            )}
                          </span>
                        )}
                      </td>
                    )
                  })
                ) : (
                  <td colSpan={columns.length}>No defined result met this constraint.</td>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function Selection({ report, option, run }: { report: MetricInspection; option: Option; run: Run }) {
  const { state } = useBoard()
  const binding = state.bindings.find((b) => b.model === run.model && b.environment === run.environment)
  const canChoose = binding?.allowOverrides.includes('operatingRule') && allowed(state, 'contributor', run)
  const binary = report.task === 'binary'
  const values = option.metrics!
  const proposal = option.name === 'preview' ? report.previewRule : undefined
  const fixed = !proposal && (option.name === 'preview' || !binary)
  const rule = proposal?.deployment ?? (fixed ? 'preview' : option.name)
  const fitted = report.options.find((o) => o.selected)?.metrics
  const destination = href('train', {
    model: run.model,
    environment: run.environment,
    id: run.resolved.pipeline.id,
    dataset: run.resolved.dataset.id,
    study: run.id,
    rule,
    cutoff: fixed ? String(option.cutoff) : undefined,
    constraint: proposal && encodeConstraint(proposal),
  })
  return (
    <section className="wb-selection" aria-label="Selected development result">
      <div className="wb-between">
        <div aria-live="polite">
          <strong>{optionTitle(option, run, report)}</strong>
          <div className="wb-caption">
            Cutoff <Value value={option.cutoff} label="selected cutoff" display={cutoff(option.cutoff!)} />
          </div>
        </div>
        {canChoose && (
          <a className="btn primary small" href={destination}>
            Use rule in new run <ArrowRight size={14} aria-hidden="true" />
          </a>
        )}
      </div>
      {fitted && !option.selected && (
        <p className="wb-effect" aria-live="polite">
          Compared with the fitted rule on these same rows,{' '}
          <strong>
            {binary
              ? difference(values.alert_count!, fitted.alert_count!, 'alerts') +
                ', ' +
                difference(values.fp!, fitted.fp!, 'false alerts') +
                ' and ' +
                difference(values.fn!, fitted.fn!, 'misses')
              : difference(values.review_count!, fitted.review_count!, 'predictions for review')}
          </strong>
          .
        </p>
      )}
      {proposal?.deployment === 'best_f_beta' && (
        <p>
          Fβ on development data <Value label="development F-beta" value={values.f_beta} />
        </p>
      )}
      <div className="wb-policy-stats">
        {binary ? (
          <>
            <Stat name="Alerts" value={values.alert_count} />
            <Stat name="True positives" value={values.tp} />
            <Stat name="False positives" value={values.fp} />
            <Stat name="Missed" value={values.fn} />
            <Stat name="True negatives" value={values.tn} />
          </>
        ) : (
          <>
            <Stat name="Accepted" value={values.accepted_count} />
            <Stat name="For review" value={values.review_count} />
            <Stat name="Coverage" value={values.coverage} rate />
            <Stat name="Accepted accuracy" value={values.accuracy_on_accepted} rate />
          </>
        )}
      </div>
      <p className="wb-caption">
        {canChoose
          ? fixed || option.name === 'fixed' || option.name === 'default_0_5'
            ? 'Review this exact cutoff in a new training request. The original model stays frozen.'
            : 'Review the rule in a new request. The pipeline will choose a new cutoff on its own development data.'
          : 'Starting a new run with this rule requires contributor access and permission to override the operating rule.'}
      </p>
    </section>
  )
}

function Inspection({ run, close }: { run: Run; close: () => void }) {
  const [report, setReport] = useState<MetricInspection>()
  const [failure, setFailure] = useState<{
    message: string
    previewCutoff?: number
    previewRule?: AdjustableRule
  }>()
  const [busy, setBusy] = useState(true)
  const [choice, select] = useState('')
  const [input, setInput] = useState('')
  const pending = useRef<AbortController | undefined>(undefined)
  const task = run.resolved.model.task
  const binary = task === 'binary'
  const classification = task !== 'regression'
  async function inspect(previewCutoff?: number, previewRule?: AdjustableRule) {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setFailure(undefined)
    setBusy(true)
    try {
      const result = await request<MetricInspection>(
        'check-metrics',
        { runId: run.id, previewCutoff, previewRule },
        AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]),
      )
      if (controller.signal.aborted) return
      if (
        result.runId !== run.id ||
        result.modelVersion !== run.receipt?.selectedModel.id ||
        result.configuration !== run.resolved.hash ||
        result.task !== task ||
        result.basisId !== run.receipt?.basis.id
      )
        throw Error('Metric evidence belongs to a different run or model. Refresh the run.')
      const preview = result.options.find((o) => o.name === 'preview')
      if (
        Boolean(preview) !== (previewCutoff != null || Boolean(previewRule)) ||
        (previewCutoff != null && preview?.cutoff !== previewCutoff) ||
        result.previewRule?.deployment !== previewRule?.deployment ||
        (previewRule &&
          result.previewRule &&
          encodeConstraint(previewRule) !== encodeConstraint(result.previewRule))
      )
        throw Error('The returned comparison does not match the requested cutoff or rule. Retry the check.')
      setReport(result)
      setInput(previewCutoff == null ? '' : String(previewCutoff))
      // Never fall back to the fitted rule when a requested constraint has
      // no feasible cutoff. The user must explicitly pick another option.
      select(preview ? 'preview' : '')
    } catch (e) {
      if (!controller.signal.aborted) {
        // A failed preview must never leave a different rule available for
        // export or training. Retry the exact request, including a zero cutoff.
        setReport(undefined)
        setFailure({
          message: e instanceof Error ? e.message : 'Could not read the registered evidence.',
          previewCutoff,
          previewRule,
        })
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  useEffect(() => {
    void inspect()
    return () => pending.current?.abort()
  }, [run.id])
  const picked = report && selectedResult(report.options, choice)
  const infeasible = choice === 'preview' && !picked
  const checks = report?.checks
  const title = binary
    ? 'Compare thresholds'
    : classification
      ? 'Compare confidence cutoffs'
      : 'Verify metrics'
  return (
    <Dialog title={title} wide={classification} close={close}>
      <div className="wb-meta">
        <strong>{run.resolved.model.name}</strong>
        {run.resolved.profile.name}
        <Value value={run.id} display={short(run.id)} label="inspected run ID" />
      </div>
      {busy && <div role="status">Checking the pinned predictions, split assignments and metrics…</div>}
      {failure && (
        <Notice tone="bad">
          {failure.message}
          {failure.previewRule && <p>Requested rule · {describeRule(failure.previewRule)}</p>}
          {failure.previewCutoff != null && <p>Requested cutoff · {failure.previewCutoff}</p>}
          <div className="wb-actions">
            <Button small onClick={() => void inspect(failure.previewCutoff, failure.previewRule)}>
              Retry verification
            </Button>
            {(failure.previewRule || failure.previewCutoff != null) && (
              <Button small onClick={() => void inspect()}>
                Return to fitted rule
              </Button>
            )}
          </div>
        </Notice>
      )}
      {report && checks && (
        <>
          {classification && (
            <>
              <div className="wb-between wb-cut-controls">
                <div>
                  <h3>Threshold split · {report.selectionRows.toLocaleString()} development rows</h3>
                  <p className="wb-caption">
                    {report.selectionPatients.toLocaleString()} patients · Final test rows excluded
                  </p>
                  {report.development && (
                    <p className="wb-caption">
                      {binary
                        ? 'Positive class · ' + String(report.development.positiveClass)
                        : 'Class order · ' + report.development.classOrder.map(String).join(', ')}
                    </p>
                  )}
                </div>
                <form
                  className="wb-actions"
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (!busy) void inspect(Number(input))
                  }}
                >
                  <Field label={binary ? 'Try a threshold' : 'Try a confidence cutoff'}>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      max="1"
                      required
                      placeholder="0 to 1"
                      value={input}
                      disabled={busy}
                      onChange={(e) => setInput(e.target.value)}
                    />
                  </Field>
                  <Button type="submit" disabled={busy}>
                    Calculate
                  </Button>
                </form>
              </div>
              {binary && (
                <AlertConstraint
                  busy={busy}
                  run={run}
                  initial={report.previewRule}
                  compare={(rule) => void inspect(undefined, rule)}
                />
              )}
              {!busy && (
                <>
                  {infeasible && (
                    <Notice tone="warn">
                      No development cutoff satisfied this constraint with a defined objective. Change the
                      constraint or choose a feasible rule.
                    </Notice>
                  )}
                  {picked && <Selection report={report} run={run} option={picked} />}
                  {binary && (
                    <p className="wb-caption">
                      Cost per row uses the same weights for every option below. False alert ×{' '}
                      {prices(report, run).fp_cost} and missed positive × {prices(report, run).fn_cost}.
                    </p>
                  )}
                  <OptionTable
                    report={report}
                    run={run}
                    picked={picked}
                    pick={(option) => select(optionKey(option))}
                  />
                  <p className="wb-caption">
                    {binary
                      ? 'A score equal to the cutoff triggers an alert. Precision is undefined with zero alerts. Constraints apply to development data. The final test can differ.'
                      : 'The highest probability wins, with ties going to the first declared class. Values below the confidence cutoff go to review.'}
                  </p>
                </>
              )}
            </>
          )}
          {!busy && (
            <>
              <div className="wb-checked">
                <BadgeCheck size={21} aria-hidden="true" />
                <div>
                  <strong>Metric checks passed · {report.testRows.toLocaleString()} final test rows</strong>
                  <p>
                    Recalculated {checks.test} model values, {checks.baseline} untuned baseline values and{' '}
                    {checks.dummy} dummy values from the saved predictions.
                  </p>
                  <p>
                    {checks.boundsReplayed
                      ? 'Replayed ' +
                        checks.intervals +
                        ' patient bootstrap intervals with ' +
                        checks.resamples +
                        ' draws.'
                      : 'Point estimates verified. Interval replay exceeded the interactive limit.'}
                  </p>
                  <small>
                    {date(report.at)} · {report.evidence.length} pinned files
                  </small>
                </div>
              </div>
              <Export
                type="metric-check"
                scope={run}
                id={run.id}
                title="Verified metrics and development results"
                value={report}
              />
            </>
          )}
        </>
      )}
    </Dialog>
  )
}

export function Thresholds({ run }: { run: Run }) {
  const { route } = useBoard()
  const open = route.filter === 'thresholds'
  function show(value: boolean) {
    // Replacing the fragment keeps Back pointed at the originating view.
    history.replaceState(
      history.state,
      '',
      href('run', { ...runLink(run), filter: value ? 'thresholds' : undefined }),
    )
    window.dispatchEvent(new Event('hashchange'))
  }
  const { model, pipeline, config } = run.resolved
  if (!run.receipt || pipeline.adapter !== 'healthpipe-v1') return null
  const m = run.receipt.metrics
  const binary = model.task === 'binary'
  const classification = model.task !== 'regression'
  const rule = declaredRule(model.task, config)
  const frozen = binary ? m.threshold : m.min_confidence
  const title = binary
    ? 'Decision threshold'
    : classification
      ? 'Confidence and review'
      : 'Metric verification'
  const controls = binary
    ? 'Compare thresholds'
    : classification
      ? 'Compare confidence cutoffs'
      : 'Verify metrics'
  return (
    <Panel
      className="wb-operating"
      title={title}
      icon={classification ? SlidersHorizontal : BadgeCheck}
      aside={classification && <Badge>Frozen at training</Badge>}
    >
      <div className="wb-pad wb-stack">
        {classification && rule && frozen != null ? (
          <>
            <div className="wb-meta">
              <strong>{describeRule(rule)}</strong>
              <Value value={frozen} label="fitted cutoff" display={cutoff(frozen)} />
            </div>
            <div className="wb-policy-stats">
              {binary ? (
                <>
                  <Stat name="Recall" value={m.recall} rate />
                  <Stat name="Precision" value={m.precision} rate />
                  <Stat name="Alert rate" value={m.alert_rate} rate />
                </>
              ) : (
                <>
                  <Stat name="Coverage" value={m.coverage} rate />
                  <Stat name="Accepted accuracy" value={m.accuracy_on_accepted} rate />
                  <Stat name="For review" value={m.review_count} />
                </>
              )}
            </div>
            <p>
              {binary ? (
                <>
                  On {m.sample_count} test rows, {m.alert_count} alerts identified {m.tp} positives and
                  included {m.fp} false positives. {m.fn} positives were missed. Positive class{' '}
                  <strong>{String(run.receipt.basis.positiveClass)}</strong>.
                </>
              ) : (
                <>
                  The model accepted {m.accepted_count} of {m.sample_count} test predictions. The remaining
                  predictions went to review.
                </>
              )}
            </p>
            <FrozenComparison run={run} />
            <p className="wb-caption">
              Explore alternatives on the separate development split. This run’s final scores stay fixed.
            </p>
          </>
        ) : (
          <p>
            Check the model, both pipeline baselines and the patient bootstrap against the saved predictions.
          </p>
        )}
        <div>
          <Button small icon={classification ? SlidersHorizontal : BadgeCheck} onClick={() => show(true)}>
            {controls}
          </Button>
        </div>
        {open && <Inspection key={run.id} run={run} close={() => show(false)} />}
      </div>
    </Panel>
  )
}
