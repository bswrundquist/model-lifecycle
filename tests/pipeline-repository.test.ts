import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { discoverPipelineDefinitions } from '../server/pipelineRepository'

test('catalog discovers current and legacy pipeline entry points at the checked revision', async t => {
  const source = await mkdtemp(join(tmpdir(), 'pipeline-definitions-test-'))
  t.after(() => rm(source, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim()
  git('init', '--quiet')
  for (const file of [
    'pipelines/advanced/pipeline.py',
    'pipelines/advanced/config.yaml',
    'pipelines/baseline/pipeline.py',
    'pipelines/legacy/config.yaml',
    'pipelines/helpers/components/train/config.yaml',
    'configs/unused.yaml',
  ]) {
    await mkdir(dirname(join(source, file)), { recursive: true })
    await writeFile(join(source, file), '')
  }
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'definitions')
  const revision = git('rev-parse', 'HEAD')
  const result = await discoverPipelineDefinitions(source)
  assert.equal(result.revision, revision)
  assert.deepEqual(result.entries, ['advanced', 'baseline', 'legacy'].map(id => ({
    id, url: source + '/tree/' + revision + '/pipelines/' + id,
  })))
})
