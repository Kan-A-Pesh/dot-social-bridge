import { readAdminToken } from './auth.mjs'
import { loadAccessPolicy } from './access-policy.mjs'
import { writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const owner = process.env.OWNER_LID?.trim()
if (owner && !/^[1-9]\d{4,19}@lid$/.test(owner)) {
  throw new Error('OWNER_LID must be a verified WhatsApp LID')
}
if ((await readAdminToken()).length < 32) {
  throw new Error('ADMIN_TOKEN must have at least 32 characters')
}
const origin = new URL(process.env.PUBLIC_URL)
if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/') {
  throw new Error('PUBLIC_URL must be an HTTPS origin')
}
const policy = await loadAccessPolicy(join(process.env.DATA_DIR, 'access-policy.json'), new Set(owner ? [owner] : []))
if (!policy.valid) {
  throw new Error('Invalid access policy. Check file permissions and remove any console user matching OWNER_LID')
}
const file = join(process.env.DATA_DIR, 'owner-identities.json')
const tmp = file + '.' + randomUUID()
writeFileSync(tmp, JSON.stringify({
  version: 1, ownerIds: owner ? [owner] : [],
  allowOwnerGroups: false, mentionOnlyGroupIds: []
}), { flag: 'wx', mode: 0o600 })
renameSync(tmp, file)
