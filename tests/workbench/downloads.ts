import { expect, type Page } from '@playwright/test'
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const ajv = new Ajv2020({ strict: false })
addFormats(ajv)
const contracts = new Map<string, ValidateFunction>()
async function valid(schema: string, value: unknown) {
  let validate = contracts.get(schema)
  if (!validate) {
    const file = resolve(import.meta.dirname, '../../public/contracts/workbench', schema + '-v1.schema.json')
    validate = ajv.compile(JSON.parse(await readFile(file, 'utf8')))
    contracts.set(schema, validate)
  }
  expect(validate(value), schema + ' · ' + ajv.errorsText(validate.errors)).toBe(true)
}

/** Read the files the browser actually saved. Evidence retains names and checks only. */
export async function verifyDownloads(page: Page, run: string) {
  const checks: string[] = []
  for (const [label, type] of [
    ['Requested settings', 'requested'], ['Immutable configuration', 'resolved'],
    ['Execution manifest', 'execution'], ['Decision evidence and rules', 'comparison'],
    ['Fitted model and runtime descriptor', 'runtime'], ['Dataset, assignment and common basis', 'evaluation'],
    ['Run record JSON', 'run'], ['Normalized training receipt', 'receipt'],
    ['Approval and acceptance history', 'approvals'], ['Inventory JSON', 'artifacts'],
    ['Promotion lineage', 'lineage'], ['Immutable handoff', 'handoff'],
  ] as const) {
    const summary = page.locator('summary').getByText(label, { exact: true }).or(page.getByText(label, { exact: true }))
    const panel = summary.locator('..')
    if (await panel.getAttribute('open') === null) await summary.click()
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      panel.getByRole('button', { name: 'Download JSON', exact: true }).click(),
    ])
    const file = download.suggestedFilename()
    expect(file).toBe('review-cohort-prod-' + type + '-' + run + '-v1.json')
    const body = await readFile(await download.path(), 'utf8')
    expect(/Bearer\s|X-Goog-Signature|access_token|PRIVATE KEY|[?&]token=/i.test(body)).toBe(false)
    const record = JSON.parse(body)
    expect(record.exportType).toBe(type)
    await valid(type === 'handoff' ? 'handoff' : 'export', record)
    if (type === 'resolved' || type === 'receipt') await valid(type, record.value)
    if (type === 'comparison') await valid('decision', record.value)
    if (type === 'approvals') for (const approval of record.value.approvals) await valid('approval', approval)
    if (type === 'artifacts') for (const artifact of record.value) await valid('artifact', artifact)
    checks.push(type)
    await summary.click()
  }
  return checks
}
