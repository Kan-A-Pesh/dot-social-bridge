import { writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const owner = process.env.OWNER_LID?.trim()
if (owner && !/^[1-9]\d{4,19}@lid$/.test(owner)) {
  throw new Error('OWNER_LID must be a verified WhatsApp LID')
}
if ((process.env.ADMIN_TOKEN?.trim().length ?? 0) < 32) {
  throw new Error('ADMIN_TOKEN must have at least 32 characters')
}
const origin = new URL(process.env.PUBLIC_URL)
if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/') {
  throw new Error('PUBLIC_URL must be an HTTPS origin')
}
const file = join(process.env.DATA_DIR, 'owner-identities.json')
const tmp = file + '.' + randomUUID()
writeFileSync(tmp, JSON.stringify({
  version: 1, ownerIds: owner ? [owner] : [],
  allowOwnerGroups: false, mentionOnlyGroupIds: []
}), { flag: 'wx', mode: 0o600 })
renameSync(tmp, file)
