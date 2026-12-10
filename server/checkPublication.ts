// Called by the binding generator so a publication must pass the same receipt
// validation as the workspace before it can become a managed training input.
import { readFileSync } from 'node:fs'
import { validateReceipt } from '../src/domain/published'

try {
  validateReceipt(JSON.parse(readFileSync(0, 'utf8')))
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Invalid dataset registration receipt.')
  process.exitCode = 1
}
