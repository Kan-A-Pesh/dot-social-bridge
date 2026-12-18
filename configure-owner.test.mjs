import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('only the configured owner is enabled and removing it revokes access', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dot-test-'))
  t.after(() => rmSync(dir, {recursive:true,force:true}))
  const file = join(dir, 'owner-identities.json')
  const run = (params = {}) => spawnSync(process.execPath,
    [fileURLToPath(new URL('./configure-owner.mjs', import.meta.url))],
    {env:{DATA_DIR:dir, ADMIN_TOKEN:'x'.repeat(32), PUBLIC_URL:'https://dot.example.org', ...params}}).status
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(run(), 0)
  assert.deepEqual(read().ownerIds, [])
  assert.equal(run({OWNER_LID:'123456789@lid'}), 0)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(read(), {version:1,ownerIds:['123456789@lid'],allowOwnerGroups:false,mentionOnlyGroupIds:[]})
  for (const params of [{OWNER_LID:'123456789'}, {OWNER_LID:'123456789@g.us'}, {ADMIN_TOKEN:'short'}, {PUBLIC_URL:'http://dot.example.org'}]) {
    assert.equal(run(params), 1)
    assert.deepEqual(read().ownerIds, ['123456789@lid'])
  }
  assert.equal(run(), 0)
  assert.deepEqual(read().ownerIds, [])
})
