import { Field } from '../components/ui'
import type { Run, Task } from '../corporate'
import {
  adjustableNames,
  decodeConstraint,
  declaredRule,
  describeRule,
  policyTitles,
  type OperatingRule,
  type RuleName,
} from '../operatingRules'
import { Notice } from './primitives'

export function ruleFor(deployment: RuleName, source?: Run): OperatingRule {
  // These visible defaults initialize a draft only after the user chooses a rule.
  // A historical comparison always uses the producer's actual constraint values.
  const fields = (source?.resolved.config.thresholds ?? {}) as Record<string, number>
  return declaredRule('binary', {
    thresholds: {
      fixed: 0.5,
      min_precision: 0.5,
      min_recall: 0.8,
      max_alert_rate: 0.2,
      fp_cost: 1,
      fn_cost: 4,
      beta: 2,
      ...fields,
      deployment,
    },
  })!
}

export function suggestedRule(
  source: Run,
  name?: string,
  cutoff?: string,
  constraint?: string,
): OperatingRule | undefined {
  if (!name || source.resolved.pipeline.adapter !== 'healthpipe-v1' || !source.receipt) return
  if (constraint !== undefined)
    return !cutoff && source.resolved.model.task === 'binary' ? decodeConstraint(name, constraint) : undefined
  if (source.resolved.model.task === 'binary' && Object.hasOwn(policyTitles, name))
    return ruleFor(name as RuleName, source)
  const n = Number(cutoff)
  if (name !== 'preview' || !cutoff?.trim() || !Number.isFinite(n) || n < 0 || n > 1) return
  if (source.resolved.model.task === 'binary') return { deployment: 'fixed', fixed: n }
  if (source.resolved.model.task === 'multiclass') return { min_confidence: n }
}

const parameters = {
  fixed: ['Positive threshold', '0 to 1, inclusive. Use an exact probability.'],
  max_alert_rate: ['Maximum alert rate', 'Use a fraction. For example, 0.2 means 20% of development rows.'],
  min_precision: ['Minimum precision', 'Required fraction of true positives among development alerts.'],
  min_recall: ['Minimum recall', 'Required fraction of positive outcomes detected on development rows.'],
  beta: ['Beta', 'Above 1 gives recall more weight. Below 1 gives precision more weight.'],
  fp_cost: ['False positive cost', 'Cost of an unnecessary alert.'],
  fn_cost: ['False negative cost', 'Cost of a missed positive.'],
  min_confidence: ['Minimum confidence', 'Send predictions below this probability for review.'],
} as const

export function RuleEditor({
  task,
  value,
  inherited,
  onChange,
  locked,
  preview,
}: {
  task: Task
  value?: OperatingRule
  inherited?: OperatingRule
  onChange: (next?: OperatingRule) => void
  locked?: string
  preview?: Run
}) {
  if (task === 'regression') return null
  const binary = task === 'binary'
  const name = value ? ('deployment' in value ? value.deployment : 'argmax') : ''
  const rule = value || inherited
  const constrained = rule && 'deployment' in rule && rule.deployment.includes('_at_')
  const fixed = rule && 'deployment' in rule && ['default_0_5', 'fixed'].includes(rule.deployment)
  if (locked)
    return (
      <Notice>
        {describeRule(rule)} · {locked}
      </Notice>
    )
  return (
    <div className="wb-stack wb-rule-editor">
      <div className="wb-form-grid">
        <Field
          label={preview ? 'Rule to compare' : binary ? 'Operating rule' : 'Review rule'}
          help={
            binary
              ? 'Choose how Healthpipe turns a positive probability into an alert.'
              : 'The most probable class wins. A confidence rule can flag uncertain results.'
          }
        >
          <select
            value={name}
            onChange={(event) => {
              const choice = event.target.value
              onChange(
                !choice
                  ? undefined
                  : choice === 'argmax'
                    ? { min_confidence: 0.5 }
                    : ruleFor(choice as RuleName, preview),
              )
            }}
          >
            {!preview && <option value="">Inherit · {describeRule(inherited)}</option>}
            {preview ? (
              adjustableNames.map((name) => (
                <option value={name} key={name}>
                  {policyTitles[name]}
                </option>
              ))
            ) : binary ? (
              Object.entries(policyTitles).map(([key, title]) => (
                <option value={key} key={key}>
                  {title}
                </option>
              ))
            ) : (
              <option value="argmax">Set minimum confidence</option>
            )}
          </select>
        </Field>
        {value &&
          Object.entries(value)
            .filter(([key]) => key !== 'deployment')
            .map(([key, amount]) => {
              const [label, help] = parameters[key as keyof typeof parameters]
              const isCost = key.endsWith('_cost')
              return (
                <Field label={label} key={key} help={help}>
                  <input
                    type="number"
                    required
                    min={key === 'beta' ? Number.MIN_VALUE : 0}
                    max={key === 'beta' ? undefined : isCost ? 1e12 : 1}
                    step="any"
                    value={Number.isFinite(amount) ? amount : ''}
                    onChange={(event) => onChange({ ...value, [key]: event.target.valueAsNumber })}
                  />
                </Field>
              )
            })}
      </div>
      {name === 'min_cost' && value && 'fp_cost' in value && value.fn_cost === 0 && value.fp_cost === 0 && (
        <Notice tone="warn">At least one error cost must be positive.</Notice>
      )}
      {binary && !preview && (
        <p className="wb-caption">
          {fixed
            ? 'The model alerts when the unrounded probability meets or exceeds the specified cutoff.'
            : 'Healthpipe freezes the cutoff before final testing. Automatic rules use only the threshold split. Ties use the highest cutoff.'}
          {constrained &&
            ' The training job fails if the constraint is infeasible. Final test performance may differ.'}
        </p>
      )}
    </div>
  )
}
