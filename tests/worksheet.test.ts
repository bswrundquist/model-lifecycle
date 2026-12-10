import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('the downloadable temporary worksheet contains the current catalog, inputs, transaction, and reviews', () => {
  const read = (path: string): string => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  const worksheet = read('bigquery/worksheet.sql')
  const ddl = read('bigquery/schema.sql')
  const schema = ddl.slice(ddl.indexOf('CREATE TABLE')).replaceAll('CREATE TABLE IF NOT EXISTS ', 'CREATE TEMP TABLE ')
  let position = 0
  for (const sql of [schema, read('bigquery/manual_rows.sql'), read('bigquery/register.sql'), read('bigquery/review.sql')]) {
    const next = worksheet.indexOf(sql.trimEnd(), position)
    assert.ok(next >= position, 'The download is missing current SQL starting with ' + sql.split('\n')[0])
    position = next + sql.trimEnd().length
  }
})
