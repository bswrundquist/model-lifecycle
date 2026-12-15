// Build the dashboard and its loopback launcher from source in an empty directory.
// Never archive the checkout, an existing dist, a desktop registration or a Terraform workspace.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { build, type InlineConfig } from 'vite'
import { entryPages } from '../server/entryPages'

const root = resolve(import.meta.dirname, '..')
const temp = await mkdtemp(join(tmpdir(), 'lifecycle-client-'))
const folder = 'model-lifecycle-desktop'
const client = join(temp, folder)
const dist = join(client, 'dist')
const launcher = 'server/workbench/desktop.mjs'
const common: InlineConfig = { root, configFile: false, envFile: false, publicDir: false, logLevel: 'warn' }

try {
  await build({
    ...common,
    plugins: [react(), entryPages(true)],
    build: { outDir: dist, license: { fileName: 'licenses.md' } },
  })
  await build({
    ...common,
    ssr: { noExternal: true },
    build: {
      ssr: 'workbench/desktop.ts', target: 'node22', outDir: join(client, 'server/workbench'),
      license: { fileName: 'licenses.md' }, emitAssets: true,
      rollupOptions: { output: { entryFileNames: 'desktop.mjs' } },
    },
  })
  const contracts = 'contracts/workbench'
  await mkdir(join(dist, contracts), { recursive: true })
  for (const file of await readdir(join(root, 'public', contracts))) {
    if (/^[a-z-]+-v1\.schema\.json$/.test(file))
      await copyFile(join(root, 'public', contracts, file), join(dist, contracts, file))
  }
  await copyFile(join(root, 'public/mark.svg'), join(dist, 'mark.svg'))
  await copyFile(join(root, 'docs/workbench/desktop.md'), join(client, 'README.md'))
  await mkdir(join(client, 'infra/workbench'), { recursive: true })
  await writeFile(join(client, 'infra/workbench/SETUP.txt'),
    'Save the desktop.json assigned to your Google account here. See README.md in the main folder.\n')
  await writeFile(join(client, 'package.json'), JSON.stringify({
    name: folder, private: true, engines: { node: '>=22.13.0' }, scripts: { start: 'node ' + launcher },
  }, null, 2) + '\n')

  // No installed packages, credentials or CLI should be needed to show first-use instructions.
  const first = spawnSync(process.execPath, [launcher], { cwd: client, env: {}, encoding: 'utf8', timeout: 10000 })
  assert.equal(first.status, 1)
  assert.match(first.stderr, /personal desktop\.json/)
  const allowed = /^(?:dist\/(?:assets\/[\w.-]+\.(?:js|css|woff2?|svg)|contracts\/workbench\/[a-z-]+-v1\.schema\.json|workbench\/index\.html|mark\.svg|licenses\.md)|server\/workbench\/(?:desktop\.mjs|licenses\.md)|package\.json|README\.md|infra\/workbench\/SETUP\.txt)$/
  const files: string[] = []
  for (const item of await readdir(client, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) continue
    const file = join(item.parentPath, item.name).slice(client.length + 1)
    assert.ok(item.isFile() && allowed.test(file), 'Unexpected package file ' + file)
    files.push(join(folder, file))
  }
  const archive = join(temp, 'client.zip')
  execFileSync('zip', ['-q', '-X', archive, ...files.sort()], { cwd: temp })
  const hash = createHash('sha256').update(await readFile(archive)).digest('hex')
  const output = join(root, 'releases', folder + '-' + hash.slice(0, 12) + '.zip')
  await mkdir(join(root, 'releases'), { recursive: true })
  await copyFile(archive, output)
  console.log(output + '\nSHA-256 ' + hash)
} finally {
  await rm(temp, { recursive: true, force: true })
}
