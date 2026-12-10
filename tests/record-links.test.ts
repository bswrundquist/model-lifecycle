import assert from 'node:assert/strict'
import test from 'node:test'
import { readRecord, recordPath, type RecordPanel } from '../src/components/recordLinks'
import { returnToApp } from '../src/domain/sourceData'

test('record links encode the immutable ID as one path segment for each detail type', () => {
  for (const type of ['release', 'assignment', 'decision', 'environmentHandoff'] as const) {
    const record: RecordPanel = { type, id: 'legacy/# r%2F?é' }
    const path = recordPath('model', record)
    assert.deepEqual(readRecord(path.slice('#/model/'.length)), record)
    assert.equal(returnToApp('/?workspace=demo' + path), '/?workspace=demo' + path)
  }
  assert.equal(readRecord('data/splits'), undefined)
  assert.deepEqual(readRecord('challengers/a/b'), { type: 'release', id: '' })
  assert.deepEqual(readRecord('data/splits/%E0%A4%A'), { type: 'assignment', id: '' })
  assert.equal(returnToApp('//elsewhere/#/model/data/splits/abc'), '/')
  for (const page of ['models/versions', 'promotion', 'pipelines/train/recipe%2Fv1', 'pipelines/train?compare=all']) {
    const from = '/?workspace=demo#/model/' + page
    assert.equal(returnToApp(from), from)
  }
})
