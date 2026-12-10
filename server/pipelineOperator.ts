import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { qualify, checkQualification } from './qualification'
import { pipelineCapability, registerTemplate, retireVersion } from './pipelines'
import { submitReserved } from './submission'
import { readShared } from './workspace'
import { byId } from '../src/domain/types'
import { readFileSync } from 'node:fs'

const {
  positionals: [command],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string' },
    version: { type: 'string' },
    file: { type: 'string' },
    id: { type: 'string' },
  },
})
async function main(): Promise<void> {
  if (command === 'register' && values.file) {
    console.log(JSON.stringify(registerTemplate(JSON.parse(readFileSync(values.file, 'utf8')))))
  } else if (command === 'list' && values.project) {
    const db = readShared().db
    console.log(JSON.stringify(pipelineCapability(db, byId(db.projects, values.project)), null, 2))
  } else if (command === 'retire' && values.version) {
    retireVersion(values.version)
  } else if (command === 'qualify' && values.project && values.version) {
    const receipt = await qualify(values.version, values.project, values.id)
    console.log(receipt.run)
    await submitReserved(receipt)
    while (!(await checkQualification(receipt))) await sleep(20000)
    console.log('Qualified ' + receipt.recipe.name + ' ' + receipt.recipe.version)
  } else
    throw Error(
      'Use list --project ID, register --file JSON, qualify --project ID --version ID [--id ID], or retire --version ID.',
    )
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
