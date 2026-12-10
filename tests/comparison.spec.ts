import { expect, test } from '@playwright/test'

test('compare a candidate with the current champion and reopen its original decision baseline', async ({
  page,
}) => {
  await page.goto('/?workspace=demo#/hospitalization-30d/challengers')
  await page.getByRole('checkbox', { name: 'Compare XGBoost v1.7', exact: true }).check()
  await page.getByRole('button', { name: 'Compare with champion', exact: true }).click()

  const comparison = page.getByRole('region', { name: 'Held-out comparison' })
  await expect(comparison).toContainText('XGBoost v1.8')
  await expect(comparison).toContainText('Simulated · Best score')
  await expect(comparison).toContainText('-0.009 absolute')
  await page.getByRole('checkbox', { name: 'Show differences only' }).check()
  await expect(page.getByRole('rowheader', { name: 'Training dataset' })).toHaveCount(0)
  await expect(page.getByRole('rowheader', { name: 'Model version' })).toBeVisible()
  await page.getByRole('button', { name: 'Close dialog' }).click()

  await page.getByRole('link', { name: 'XGBoost v1.7', exact: true }).click()
  await page.getByRole('button', { name: 'Compare decision models' }).click()
  await expect(comparison).toContainText('XGBoost v1.5')
  await expect(comparison).toContainText('Incumbent at decision')
  await expect(comparison).toContainText('Champion retained.')
  await expect(comparison).toContainText(
    'The improvement of 0.005 falls below the required 0.010 absolute',
  )
})
