// Run with the coordinator identity, which alone can append to the raw table.
// A cursor is an outbox key, independent of the catalog history cursor.
import { createStore, type StoreConfig } from './index'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    limit: { type: 'string', default: '50' },
    pages: { type: 'string', default: '1' },
    cursor: { type: 'string' },
  },
})
const config: StoreConfig = JSON.parse(process.env.WB_STORE ?? '{}')
if (!['sqlite', 'cloud'].includes(config.kind)) throw Error('Set WB_STORE to the explicit authority and catalog JSON.')
const pages = Number(values.pages)
if (!Number.isSafeInteger(pages) || pages < 1 || pages > 1000) throw Error('Choose 1 to 1,000 pages.')
if (values.cursor && !/^[a-f0-9]{64}$/.test(values.cursor)) throw Error('Invalid reconciliation cursor.')
const store = createStore(config)
let cursor = values.cursor
try {
  for (let index = 0; index < pages; index++) {
    const stats = await store.reconcile(Number(values.limit), cursor)
    console.log(JSON.stringify({ page: index + 1, ...stats }))
    if (stats.quarantined) process.exitCode = 2
    if (!stats.cursor) break
    cursor = stats.cursor
  }
} catch {
  console.error('Reconciliation failed. Inspect coordinator IAM, query cap and catalog schema, then replay this page.')
  process.exitCode = 1
} finally {
  await store.close()
}
