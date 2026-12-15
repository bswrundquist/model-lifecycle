// Read-only against the two existing synthetic Dev classifiers. The caller
// aborts any attempted command in this mode, including an accidental submit.
import assert from 'node:assert/strict'
import { AxeBuilder } from '@axe-core/playwright'
import { href, parseHash } from '../src/workbench/navigation.ts'
import { decodeConstraint } from '../src/operatingRules.ts'

const button = (root, name) => root.getByRole('button', { name, exact: true })
const input = (root, name) => root.getByRole('spinbutton', { name, exact: true })
const menu = (root, name) => root.getByRole('combobox', { name, exact: true })
const role = (run, name) => run.resolved.split.roles.find((r) => r.name === name)
const fields = {
  beta: 'Beta',
  fp_cost: 'False positive cost',
  fn_cost: 'False negative cost',
  max_alert_rate: 'Maximum alert rate',
  min_recall: 'Minimum recall',
  min_precision: 'Minimum precision',
}
async function scan(page) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  assert.deepEqual(
    result.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
    [],
  )
}
function checkBinary(option, rows, rule) {
  const m = option.metrics
  assert.ok(m, 'Expected a feasible selection for this synthetic constraint')
  assert.equal(m.sample_count, rows)
  assert.equal(m.threshold, option.cutoff)
  assert.equal(m.tp + m.fp + m.tn + m.fn, rows)
  assert.equal(m.alert_count, m.tp + m.fp)
  assert.equal(m.alert_rate, m.alert_count / rows)
  assert.equal(m.precision, m.alert_count ? m.tp / m.alert_count : null)
  assert.equal(m.recall, m.tp / (m.fn + m.tp))
  if ('min_precision' in rule) assert.ok(m.precision >= rule.min_precision)
  if ('min_recall' in rule) assert.ok(m.recall >= rule.min_recall)
  if ('max_alert_rate' in rule) assert.ok(m.alert_rate <= rule.max_alert_rate)
  if ('fp_cost' in rule) assert.equal(m.expected_cost, (rule.fp_cost * m.fp + rule.fn_cost * m.fn) / rows)
  if ('beta' in rule) {
    const b2 = rule.beta ** 2
    assert.ok(Math.abs(m.f_beta - ((1 + b2) * m.tp) / (b2 * (m.tp + m.fn) + m.alert_count)) < 1e-12)
  }
}
export async function verifyRules(page, [binary, multi], { api, origin, checkView, download, save }) {
  const evidence = []
  const recoveries = []
  const next = (name) => page.waitForResponse((r) => r.url() === api + name, { timeout: 180000 })
  const inspect = async (click) => {
    const reply = next('check-metrics')
    await click()
    const response = await reply
    assert.equal(response.status(), 200, 'Metric check failed')
    const report = await response.json()
    await page
      .getByRole('dialog')
      .getByText(/Metric checks passed/)
      .waitFor()
    return report
  }
  for (const run of [binary, multi]) {
    const isBinary = run === binary
    const scope = { model: run.model, environment: run.environment, id: run.id }
    if (isBinary)
      await page.goto(origin + '/' + href('overview', { model: scope.model, environment: scope.environment }))
    const original = await inspect(() =>
      isBinary
        ? page.getByRole('link', { name: 'Compare thresholds', exact: true }).click()
        : page.goto(origin + '/' + href('run', { ...scope, filter: 'thresholds' })),
    )
    assert.equal(original.runId, run.id)
    assert.equal(original.selectionRows, role(run, 'threshold').rows)
    assert.equal(original.selectionPatients, role(run, 'threshold').patients)
    assert.equal(original.testRows, role(run, 'test').rows)
    assert.equal(original.selectionSplit, 'threshold')
    assert.equal(original.evaluationSplit, 'test')
    assert.deepEqual(original.finalMetrics.test, run.receipt.metrics)
    assert.deepEqual(original.development.classOrder, run.resolved.config.class_order)
    const modal = page.getByRole('dialog')
    const use = modal.getByRole('link', { name: 'Use rule in new run', exact: true })
    const cases = isBinary
      ? [
          { deployment: 'best_f_beta', beta: 0.7 },
          { deployment: 'min_cost', fp_cost: 2, fn_cost: 9 },
          { deployment: 'precision_at_min_recall', min_recall: 0.82 },
          { deployment: 'recall_at_min_precision', min_precision: 0.65 },
          { deployment: 'recall_at_max_alert_rate', max_alert_rate: 0.18 },
        ]
      : [{ min_confidence: 0.67 }]
    if (isBinary) await modal.getByText('Try an alert limit, error costs or a performance constraint').click()
    let report
    for (const rule of cases) {
      if (isBinary) {
        await menu(modal, 'Rule to compare').selectOption(rule.deployment)
        for (const [key, value] of Object.entries(rule)) {
          if (key !== 'deployment') await input(modal, fields[key]).fill(String(value))
        }
      } else await input(modal, 'Try a confidence cutoff').fill(String(rule.min_confidence))
      const calculate = () => button(modal, isBinary ? 'Calculate rule' : 'Calculate').click()
      if (rule.deployment === 'min_cost' || !isBinary) {
        // Interrupt just the first attempt in Chrome. The retry must reach the
        // actual GCP verifier with exactly the same, non-default inputs.
        const endpoint = api + 'check-metrics'
        await page.route(
          endpoint,
          (route) =>
            route.fulfill({
              status: 503,
              json: { error: 'Interrupted verification in browser test.' },
            }),
          { times: 1 },
        )
        const first = page.waitForRequest(endpoint)
        await calculate()
        const sent = (await first).postDataJSON()
        const retry = button(modal, 'Retry verification')
        await retry.waitFor()
        assert.equal(await use.count(), 0)
        assert.equal(await modal.getByText(/Metric checks passed/).count(), 0)
        assert.equal(await modal.getByText('Verified metrics and development results').count(), 0)
        assert.equal(await modal.getByRole('radio').count(), 0)
        assert.equal(await button(modal, 'Return to fitted rule').count(), 1)
        const retried = page.waitForRequest(endpoint)
        report = await inspect(() => retry.click())
        assert.deepEqual((await retried).postDataJSON(), sent)
        recoveries.push(sent)
      } else report = await inspect(calculate)
      assert.deepEqual(report.finalMetrics, original.finalMetrics)
      assert.deepEqual(report.evidence, original.evidence)
      assert.deepEqual(
        report.options.filter((o) => o.name !== 'preview'),
        original.options,
      )
      const o = report.options.find((o) => o.name === 'preview')
      assert.equal(o.selected, false)
      assert.deepEqual(report.development.rules.preview, rule)
      if (isBinary) {
        const pricing = report.development.pricing
        const rates = rule.deployment === 'min_cost' ? rule : run.resolved.config.thresholds
        assert.deepEqual([pricing.fp_cost, pricing.fn_cost], [rates.fp_cost, rates.fn_cost])
        for (const { name, metrics } of report.options)
          assert.equal(
            pricing.perRow[name],
            metrics ? (metrics.fp * rates.fp_cost + metrics.fn * rates.fn_cost) / report.selectionRows : null,
          )
      }
      await modal
        .getByRole('radio', { name: isBinary ? /Preview ·/ : /Custom cutoff/, checked: true })
        .waitFor()
      await use.waitFor()
      const target = parseHash(await use.getAttribute('href'))
      assert.equal(target.study, run.id)
      assert.equal(target.environment, scope.environment)
      assert.equal(target.page, 'train')
      if (isBinary) {
        assert.deepEqual(report.previewRule, rule)
        assert.equal(target.cutoff, undefined)
        assert.deepEqual(decodeConstraint(target.rule, target.constraint), rule)
        checkBinary(o, original.selectionRows, rule)
      } else {
        assert.equal(o.cutoff, rule.min_confidence)
        assert.equal(o.metrics.review_count + o.metrics.accepted_count, original.selectionRows)
        assert.equal(o.metrics.coverage, o.metrics.accepted_count / original.selectionRows)
        assert.equal(target.cutoff, String(rule.min_confidence))
      }
      if (rule.deployment === 'min_cost' || !isBinary) {
        const label = 'preview-' + (isBinary ? 'cost' : 'confidence')
        await checkView(page, label)
        await scan(page)
        await checkView(page, label, 390, 844)
        await scan(page)
        await page.setViewportSize({ width: 1366, height: 768 })
        if (isBinary) {
          const pricing = report.development.pricing
          const rows = await modal.locator('.wb-options tbody tr').evaluateAll((nodes) =>
            nodes.map((n) => {
              const cell = n.querySelector('td[data-column="Cost / row"] span[title]')
              return cell ? Number(cell.getAttribute('title')) : null
            }),
          )
          const expected = [
            o,
            ...original.options.filter((v) => v.selected),
            ...original.options.filter((v) => !v.selected),
          ]
          assert.deepEqual(
            rows,
            expected.map((v) => pricing.perRow[v.name]),
          )
          const cost = await download(modal, 'Verified metrics and development results', 'metric-check')
          assert.deepEqual(cost.value, report)
          await save('metric-check', cost)
        }
      }
      evidence.push({
        run: run.id,
        rule,
        rows: original.selectionRows,
        patients: original.selectionPatients,
        cutoff: o.cutoff,
        metrics: o.metrics,
        revision: report.revision,
      })
      console.log('Matched development rule', rule.deployment || 'min_confidence', o.cutoff)
    }
    const file = await download(modal, 'Verified metrics and development results', 'metric-check')
    assert.deepEqual(file.value, report)
    await use.click()
    await page.waitForURL((url) => url.hash.startsWith('#/workbench/train?'))
    await page.reload()
    const rule = cases.at(-1)
    const label = isBinary ? 'Maximum alert rate' : 'Minimum confidence'
    assert.equal(
      await input(page, label).inputValue(),
      String(isBinary ? rule.max_alert_rate : rule.min_confidence),
    )
    const review = next('preflight')
    await button(page, 'Review training').click()
    const reply = await review
    assert.equal(reply.status(), 200)
    const data = await reply.json()
    assert.ok(data.ready)
    assert.deepEqual(data.request.overrides.operatingRule, rule)
    assert.deepEqual(data.resolved.settings.operatingRule, rule)
    assert.equal(data.resolved.split.id, run.resolved.split.id)
    for (const [key, value] of Object.entries(rule)) assert.equal(data.resolved.config.thresholds[key], value)
    await page.getByText('Ready for submission', { exact: true }).waitFor()
    await checkView(page, 'preview-' + run.model + '-review')
  }
  const response = await page.request.get(api + 'state')
  assert.equal(response.status(), 200)
  const after = await response.json()
  for (const run of [binary, multi]) {
    const persisted = after.runs.find((r) => r.id === run.id)
    for (const key of ['receipt', 'decision', 'handoff', 'accepted', 'resolved'])
      assert.deepEqual(persisted[key], run[key])
  }
  return {
    previews: evidence,
    recoveries,
    accessibilityScans: 4,
    preflights: 2,
    unchanged: true,
    commands: 0,
  }
}
