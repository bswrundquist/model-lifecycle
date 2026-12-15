import { useState } from 'react'
import { ArrowRight, Plus, Trash2 } from 'lucide-react'
import { Button, Field } from '../components/ui'
import type { Binding, Gate, Policy, Role, Rule, Task } from '../corporate'
import { metricName } from './lifecycle'
import { Dialog, Notice } from './primitives'

import { policyMetrics as choices } from '../workbenchMetrics'
import { metricRule, policyIssue } from './bindingOptions'

function RuleFields({
  task,
  rule,
  change,
  label,
  legacy,
}: {
  task: Task
  rule: Rule
  change: (rule: Rule) => void
  label: string
  legacy?: boolean
}) {
  return (
    <div className="wb-form-grid">
      <Field label={label + ' metric'}>
        <select value={rule.metric} onChange={(e) => change(metricRule(e.target.value))}>
          {legacy && rule.metric !== 'roc_auc' && (
            <option value={rule.metric} disabled>
              {metricName(rule.metric)} (unsupported)
            </option>
          )}
          {[...new Set(legacy ? ['roc_auc'] : [...choices[task], rule.metric])].map((key) => (
            <option value={key} key={key}>
              {metricName(key)}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Better scores">
        <select
          value={rule.direction}
          onChange={(e) => change({ ...rule, direction: e.target.value as Rule['direction'] })}
        >
          <option value="maximize">Higher</option>
          <option value="minimize">Lower</option>
        </select>
      </Field>
      <Field label={rule.direction === 'maximize' ? 'Minimum quality' : 'Maximum error'}>
        <input
          key={rule.metric}
          type="number"
          required
          step="any"
          defaultValue={Number.isFinite(rule.quality) ? rule.quality : ''}
          onChange={(e) => change({ ...rule, quality: e.target.valueAsNumber })}
        />
      </Field>
    </div>
  )
}

export function PolicyEditor({
  binding,
  task,
  close,
  review,
  back,
  legacy,
}: {
  binding: Binding
  task: Task
  close: () => void
  review: (binding: Binding) => void
  back?: (policy: Policy) => void
  legacy?: boolean
}) {
  const [policy, setPolicy] = useState(binding.policy)
  const issue = policyIssue(policy, legacy)
  const nextMetric = choices[task].find(
    (key) => key !== policy.metric && !policy.guardrails.some((g) => g.metric === key),
  )
  const change = (patch: Partial<Policy>) => setPolicy((current) => ({ ...current, ...patch }))
  const gates: [Gate, string][] = [
    ['training', 'Before training'],
    ['acceptance', 'Before accepting a champion'],
    ['handoff', 'Before issuing a handoff'],
  ]
  return (
    <Dialog title="Champion rule and approvals" close={close} wide>
      <form
        className="wb-stack"
        onInvalidCapture={(event) => {
          const panel = (event.target as HTMLElement).closest('details')
          if (panel) panel.open = true
        }}
        onSubmit={(e) => {
          e.preventDefault()
          if (!issue) review({ ...binding, policy })
        }}
      >
        <Notice>
          {binding.model} · {binding.environment} ·{' '}
          {binding.revision ? 'v' + binding.revision : 'New binding'}. The first champion must meet the
          absolute gates. A later challenger must also beat its incumbent.
        </Notice>
        <RuleFields legacy={legacy} task={task} rule={policy} change={change} label="Primary" />
        <div className="wb-form-grid">
          <Field label="Improvement rule">
            <select
              value={policy.relative ? 'relative' : 'absolute'}
              onChange={(e) => change({ relative: e.target.value === 'relative' })}
            >
              <option value="absolute">Absolute difference</option>
              <option value="relative">Relative difference</option>
            </select>
          </Field>
          <Field
            label="Required improvement"
            help={
              policy.relative
                ? 'Use a fraction. For example, 0.05 requires a 5% gain.'
                : 'Use the metric’s original units.'
            }
          >
            <input
              type="number"
              required
              step="any"
              min={0}
              defaultValue={Number.isFinite(policy.margin) ? policy.margin : ''}
              onChange={(e) => change({ margin: e.target.valueAsNumber })}
            />
          </Field>
          <Field label="Minimum evaluation rows">
            <input
              type="number"
              required
              min={1}
              defaultValue={Number.isFinite(policy.minRows) ? policy.minRows : ''}
              onChange={(e) => change({ minRows: e.target.valueAsNumber })}
            />
          </Field>
        </div>
        <label className="wb-actions">
          <input
            type="checkbox"
            checked={policy.requireCard}
            onChange={(e) => change({ requireCard: e.target.checked })}
          />
          Require a verified model card
        </label>
        <details>
          <summary>Secondary guardrails ({policy.guardrails.length})</summary>
          <div className="wb-stack">
            {policy.guardrails.map((rule, index) => (
              <div className="wb-actions" key={index + '-' + policy.guardrails.length}>
                <RuleFields
                  legacy={legacy}
                  task={task}
                  rule={rule}
                  label={'Guardrail ' + (index + 1)}
                  change={(next) =>
                    change({ guardrails: policy.guardrails.map((r, i) => (i === index ? next : r)) })
                  }
                />
                <Button
                  small
                  icon={Trash2}
                  onClick={() => change({ guardrails: policy.guardrails.filter((_, i) => i !== index) })}
                >
                  Remove
                </Button>
              </div>
            ))}
            {!legacy && nextMetric && policy.guardrails.length < 10 && (
              <div>
                <Button
                  small
                  icon={Plus}
                  onClick={() =>
                    change({
                      guardrails: [...policy.guardrails, metricRule(nextMetric)],
                    })
                  }
                >
                  Add guardrail
                </Button>
              </div>
            )}
          </div>
        </details>
        <h3>Approval gates</h3>
        <div className="wb-columns">
          <div className="wb-stack">
            {gates.map(([gate, name]) => (
              <label key={gate} className="wb-actions">
                <input
                  type="checkbox"
                  checked={policy.approvals.includes(gate)}
                  onChange={(e) =>
                    change({
                      approvals: e.target.checked
                        ? [...policy.approvals, gate]
                        : policy.approvals.filter((item) => item !== gate),
                    })
                  }
                />
                {name}
              </label>
            ))}
          </div>
          <div className="wb-stack">
            <Field label="Required reviewer role">
              <select
                value={policy.approverRole}
                onChange={(e) => change({ approverRole: e.target.value as Role })}
              >
                <option value="approver">Approver</option>
                <option value="administrator">Administrator</option>
                <option value="contributor">Contributor</option>
              </select>
            </Field>
            <label className="wb-actions">
              <input
                type="checkbox"
                checked={policy.separateDuties}
                onChange={(e) => change({ separateDuties: e.target.checked })}
              />
              Require someone other than the requester
            </label>
          </div>
        </div>
        {issue && <Notice tone="warn">{issue}</Notice>}
        <div className="wb-actions wb-end wb-dialog-actions">
          {back && <Button onClick={() => back(policy)}>Back to binding</Button>}
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!!issue} icon={ArrowRight}>
            {back ? 'Preview changes' : 'Review policy'}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
