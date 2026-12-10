import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { useWorkspace } from './workspace'
import { Empty, fmtDate, metricScore } from './ui'
import { byId, trialsOf, type Decision, type Experiment } from '../domain/types'
import { eligibility, validationMetric } from '../domain/engine'

const tip = {
  border: 'var(--border)',
  background: 'var(--surface)',
  color: 'var(--ink)',
  borderRadius: 'var(--radius-control)',
  fontSize: 'var(--text-caption)',
  boxShadow: 'var(--float-shadow)',
}
const axis = { fill: 'var(--muted)', fontSize: 12, fontFamily: 'var(--font-sans)' }
export function PerformanceChart({ decisions }: { decisions: Decision[] }) {
  if (!decisions.length)
    return (
      <Empty
        title="No comparable decisions yet"
        message="The chart will appear after a held-out comparison finishes."
      />
    )
  const data = decisions.map((d) => ({
    date: fmtDate(d.at),
    score: d.score,
    challenger: d.challengerScore,
    decision: d.id,
  }))
  const low = Math.min(...data.map((d) => Math.min(d.score, d.challenger))),
    high = Math.max(...data.map((d) => Math.max(d.score, d.challenger)))
  const pad = Math.max((high - low) * 0.16, Math.abs(high) * 0.003, 0.001)
  return (
    <div
      className="performance-plot"
      role="img"
      aria-label={
        'Champion scores on a shared held-out evaluation: ' +
        data.map((d) => d.date + ' ' + d.score).join(', ')
      }
    >
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart data={data} margin={{ top: 10, left: -8, right: 10, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--line)" />
          <XAxis
            dataKey="date"
            tick={axis}
            axisLine={false}
            tickLine={false}
            tickMargin={10}
            interval="preserveStartEnd"
            minTickGap={18}
          />
          <YAxis
            domain={[low - pad, high + pad]}
            ticks={Array.from({ length: 4 }, (_, i) => low - pad + (i * (high - low + 2 * pad)) / 3)}
            interval={0}
            tickFormatter={(n) => Number(n).toFixed(Math.max(0,Math.min(12,Math.ceil(-Math.log10((high-low+2*pad)/3))+1)))}
            tick={axis}
            axisLine={false}
            tickLine={false}
            width={53}
            tickMargin={7}
          />
          <Tooltip
            contentStyle={tip}
            itemStyle={{ color: 'var(--ink)' }}
            formatter={(n, name) => [metricScore(Number(n), decisions[0].policy.metric), name]}
            cursor={{ stroke: 'var(--control-line)' }}
          />
          <Area
            isAnimationActive={false}
            type="linear"
            name="Champion"
            dataKey="score"
            stroke="var(--accent)"
            strokeWidth={2.5}
            fill="var(--chart-fill)"
            dot={{ fill: 'var(--surface)', strokeWidth: 2.3, r: 3.7 }}
          />
          <Line
            isAnimationActive={false}
            name="Challenger"
            type="linear"
            dataKey="challenger"
            // Each decision tested a different challenger, so plot points rather than a joining line.
            stroke="none"
            dot={{ fill: 'var(--chart-secondary)', stroke: 'var(--surface)', strokeWidth: 1, r: 3.4 }}
            activeDot={{ fill: 'var(--chart-secondary)', r: 4.5 }}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
export function OptimizationChart({ experiment: e }: { experiment: Experiment }) {
  const { db } = useWorkspace(),
    policy = byId(db.policies, e.policyId)
  let best: number | null = null
  const data = trialsOf(db, e.id)
    .filter((t) => t.state === 'completed' && validationMetric(db, e, t))
    .sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0) || a.number - b.number)
    .map((t) => {
      const v = validationMetric(db, e, t)!.value
      if (!eligibility(db, e, t))
        best =
          best === null ? v : policy.direction === 'maximize' ? Math.max(best, v) : Math.min(best, v)
      return { trial: 'T' + t.number, validation: v, best }
    })
  if (!data.length)
    return (
      <Empty
        title="Waiting for validation results"
        message="Completed trials with the frozen validation context appear here."
      />
    )
  return (
    <div className="optimization-plot">
      <ResponsiveContainer width="100%" height="100%" minWidth={0}>
        <ComposedChart data={data} margin={{ left: 0, right: 14, top: 12 }}>
          <CartesianGrid vertical={false} stroke="var(--line)" />
          <XAxis dataKey="trial" tick={axis} tickLine={false} axisLine={false} />
          <YAxis domain={['auto', 'auto']} tick={axis} width={48} axisLine={false} tickLine={false} />
          <Tooltip
            contentStyle={tip}
            itemStyle={{ color: 'var(--ink)' }}
            cursor={{ stroke: 'var(--control-line)' }}
          />
          <Line
            type="stepAfter"
            name="Best so far"
            dataKey="best"
            stroke="var(--accent)"
            strokeWidth={2.5}
            dot={false}
            isAnimationActive={false}
          />
          <Line
            dataKey="validation"
            name="Validation score"
            stroke="transparent"
            dot={{ r: 4, fill: 'var(--chart-secondary)', stroke: 'var(--surface)', strokeWidth: 1 }}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
