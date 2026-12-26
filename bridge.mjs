import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { constants } from 'node:fs'
import { chmod, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  validConversation,
  accessPolicyRevision,
  conversationRule,
  loadAccessPolicy,
  normalizeTransportJid,
  permissionForMessage,
  persistAccessPolicy
} from './access-policy.mjs'
import { voiceSeconds } from './transcribe.mjs'

const STORE_VERSION = 1
const STATUS_BROADCAST = 'status@broadcast'
const USER_JID = /^[1-9]\d{4,19}@s\.whatsapp\.net$/
const GROUP_JID = /^[1-9]\d{4,19}(?:-[1-9]\d{4,19})?@g\.us$/
const LID_JID = /^[1-9]\d{4,19}@lid$/
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MAX_STORED_TEXT_BYTES = 32_000
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_IMAGE_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const MAX_MEDIA_BYTES = 20 * 1024 * 1024
const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000
const MEDIA_TYPES = ['image', 'video', 'document', 'audio']
const MAX_VOICE_SECONDS = 10 * 60
const MAX_VOICE_BYTES = 5 * 1024 * 1024
// Baileys marks a message it could not decrypt with this stub type.
const CIPHERTEXT_STUB = 2
const VOICE_LOOKBACK_MS = 5 * 60_000
const VOICE_WAIT_MS = 5 * 60_000
const VOICE_UNAVAILABLE = '[Voice message could not be transcribed. Ask the sender to record it again in WhatsApp, keep it under 10 minutes, or write the request.]'
const OWNER_IDENTITIES_VERSION = 1
const MAX_OWNER_IDENTITIES = 10
const MAX_GROUP_CACHE_ENTRIES = 100
const GROUP_CACHE_TTL_MS = 5 * 60 * 1000

function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`)
  }
}

function assertChatId(chatId) {
  if (typeof chatId !== 'string' || !(USER_JID.test(chatId) || GROUP_JID.test(chatId) || LID_JID.test(chatId))) {
    throw new TypeError('chatId must be a WhatsApp user, group, or LID JID')
  }
}

function parseLimit(value, fallback, max) {
  const limit = value === undefined ? fallback : Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new TypeError(`limit must be an integer between 1 and ${max}`)
  }
  return limit
}

// Dot can only correct a request when it learns why the request was refused.
function groupError(message) {
  return Object.assign(new Error(message), { rpcCode: -32602 })
}

// Each row lists the addresses of one current member.
function memberAddresses(metadata) {
  return metadata.participants.map(p => [p?.id, p?.lid, p?.phoneNumber].map(normalizeIdentityJid).filter(Boolean))
}

// The sender must be listed now, under the address they wrote from. A row giving
// that address another LID than the message did designates somebody else.
function senderIsListed(message, members) {
  const isLid = (id) => id.endsWith('@lid')
  const senderId = normalizeIdentityJid(message.senderId)
  const lids = storedIdentities(message).filter(isLid)
  return members.some((row) => row.includes(senderId)
    && (!lids.length || !row.some(isLid) || row.some((id) => lids.includes(id))))
}

function textRequestHash(text, mentions) {
  return hashText(mentions.length ? JSON.stringify([text, mentions]) : text)
}

function consoleError(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

function normalizeConsoleWhatsAppId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (/^\+?[1-9]\d{4,19}$/.test(trimmed)) return `${trimmed.replace(/^\+/, '')}@s.whatsapp.net`
  const jid = normalizeTransportJid(trimmed)
  return jid && !GROUP_JID.test(jid) ? jid : null
}

function consoleProfile(user) {
  if (!user || typeof user !== 'object' || Array.isArray(user)) throw consoleError('user is required')
  const keys = Object.keys(user)
  if (keys.some((key) => !['displayName', 'id', 'instagramUsername', 'level', 'whatsappId'].includes(key))) {
    throw consoleError('user contains unknown fields')
  }
  const whatsappId = normalizeConsoleWhatsAppId(user.whatsappId)
  if (!whatsappId) throw consoleError('whatsappId must be a phone number or WhatsApp user JID')
  if (!['L2', 'L3', 'L4', 'L5'].includes(user.level)) throw consoleError('level must be L2, L3, L4, or L5')
  if (
    typeof user.displayName !== 'string'
    || user.displayName.trim().length < 1
    || user.displayName.trim().length > 100
    || Buffer.byteLength(user.displayName.trim()) > 512
    || /[\u0000-\u001f\u007f]/.test(user.displayName)
  ) throw consoleError('displayName is invalid')
  if (user.instagramUsername !== undefined && user.instagramUsername !== null && (
    typeof user.instagramUsername !== 'string'
    || user.instagramUsername.trim().length > 128
    || /[\u0000-\u001f\u007f]/.test(user.instagramUsername)
  )) throw consoleError('instagramUsername is invalid')
  return {
    hasId: user.id !== undefined,
    id: user.id === undefined ? null : normalizeConsoleWhatsAppId(user.id),
    whatsappId,
    displayName: user.displayName.trim(),
    instagramUsername: typeof user.instagramUsername === 'string' && user.instagramUsername.trim().length > 0
      ? user.instagramUsername.trim()
      : null,
    level: user.level
  }
}

function toTimestampMs(value) {
  if (value === null || value === undefined) return Date.now()
  let numeric
  if (typeof value === 'number') numeric = value
  else if (typeof value === 'bigint') numeric = Number(value)
  else if (typeof value === 'string') numeric = Number(value)
  else if (typeof value?.toNumber === 'function') numeric = value.toNumber()
  else if (Number.isInteger(value?.low)) numeric = value.low + (value.high || 0) * 0x100000000
  if (!Number.isFinite(numeric) || numeric <= 0) return Date.now()
  return numeric < 1_000_000_000_000 ? Math.trunc(numeric * 1000) : Math.trunc(numeric)
}

function boundedString(value, maxCharacters, maxBytes) {
  if (typeof value !== 'string') return null
  let result = ''
  let characters = 0
  let bytes = 0
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character)
    if (characters + character.length > maxCharacters || bytes + characterBytes > maxBytes) break
    result += character
    characters += character.length
    bytes += characterBytes
  }
  return result
}

function unwrapMessage(message) {
  let current = message
  for (let depth = 0; depth < 5 && current; depth += 1) {
    const wrapped = current.ephemeralMessage?.message
      ?? current.viewOnceMessage?.message
      ?? current.viewOnceMessageV2?.message
      ?? current.viewOnceMessageV2Extension?.message
      ?? current.documentWithCaptionMessage?.message
      ?? current.editedMessage?.message
    if (!wrapped) break
    current = wrapped
  }
  return current
}

function normalizeIdentityJid(value) {
  if (typeof value !== 'string') return null
  const match = /^([1-9]\d{4,19})(?::\d+)?@(s\.whatsapp\.net|lid)$/.exec(value)
  return match ? `${match[1]}@${match[2]}` : null
}

// WhatsApp names one member by a phone number or by a LID, sometimes both.
function senderIdentities(key) {
  return [...new Set([key?.participant, key?.participantAlt].map(normalizeIdentityJid).filter(Boolean))]
}

const storedIdentities = (item) => item._senderIds ?? senderIdentities({ participant: item.senderId })

function extractContextInfo(rawMessage) {
  const message = unwrapMessage(rawMessage)
  return message?.extendedTextMessage?.contextInfo
    ?? message?.imageMessage?.contextInfo
    ?? message?.videoMessage?.contextInfo
    ?? message?.documentMessage?.contextInfo
    ?? message?.audioMessage?.contextInfo
    ?? message?.stickerMessage?.contextInfo
    ?? null
}

function extractMentionedJids(rawMessage) {
  const mentionedJids = extractContextInfo(rawMessage)?.mentionedJid
  if (!Array.isArray(mentionedJids)) return []
  return [...new Set(mentionedJids.map(normalizeIdentityJid).filter(Boolean))].slice(0, 32)
}

function extractNonJidMentions(rawMessage) {
  const value = extractContextInfo(rawMessage)?.nonJidMentions
  if (value === undefined || value === null) return null
  return value === 0 || value === 1 ? value : 'invalid'
}

function extractReplyReference(rawMessage) {
  const contextInfo = extractContextInfo(rawMessage)
  const id = contextInfo?.stanzaId
  const participant = normalizeIdentityJid(contextInfo?.participant)
  if (typeof id !== 'string' || id.length < 1 || id.length > 256) return null
  return { id, participant }
}

function safeDirectPath(directPath, url) {
  let candidate = directPath
  if (candidate === undefined || candidate === null || candidate === '') {
    try {
      const parsed = new URL(url)
      if (
        parsed.protocol !== 'https:'
        || parsed.hostname !== 'mmg.whatsapp.net'
        || parsed.port
        || parsed.username
        || parsed.password
      ) return null
      candidate = `${parsed.pathname}${parsed.search}`
    } catch {
      return null
    }
  }
  if (
    typeof candidate !== 'string'
    || candidate.length < 2
    || candidate.length > 4096
    || !candidate.startsWith('/')
    || candidate.startsWith('//')
    || candidate.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(candidate)
  ) return null
  try {
    const parsed = new URL(`https://mmg.whatsapp.net${candidate}`)
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'mmg.whatsapp.net' || parsed.port) return null
  } catch {
    return null
  }
  return candidate
}

function binaryBase64(value) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) return null
  if (value.byteLength !== 32) return null
  return Buffer.from(value).toString('base64')
}

function declaredFileLength(value) {
  let numeric
  if (typeof value === 'number') numeric = value
  else if (typeof value === 'bigint') numeric = Number(value)
  else if (typeof value === 'string' && /^\d+$/.test(value)) numeric = Number(value)
  else if (typeof value?.toNumber === 'function') numeric = value.toNumber()
  else if (Number.isInteger(value?.low)) numeric = value.low + (value.high || 0) * 0x100000000
  return Number.isFinite(numeric) && Number.isInteger(numeric) && numeric >= 0 ? numeric : null
}

function extractMediaDownload(rawMessage, mediaType) {
  if (!MEDIA_TYPES.includes(mediaType)) return null
  const message = unwrapMessage(rawMessage)
  const media = message?.[`${mediaType}Message`]
  const mediaKey = binaryBase64(media?.mediaKey)
  const directPath = safeDirectPath(media?.directPath, media?.url)
  if (!mediaKey || !directPath) return null
  return {
    mediaKey,
    directPath,
    fileLength: declaredFileLength(media.fileLength),
    fileSha256: binaryBase64(media.fileSha256),
    fileEncSha256: binaryBase64(media.fileEncSha256),
    ...(mediaType === 'audio' ? { seconds: declaredFileLength(media.seconds) } : {})
  }
}

function sanitizeFileName(value, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new TypeError('fileName is required')
    return null
  }
  if (typeof value !== 'string') throw new TypeError('fileName must be a string')
  const leaf = value.replace(/[\r\n]/g, '').split(/[\\/]/).pop().trim()
  const fileName = boundedString(leaf, 255, 1024)
  if (!fileName) {
    if (required) throw new TypeError('fileName is required')
    return null
  }
  return fileName
}

function validateMimeType(value, kind) {
  if (typeof value !== 'string' || value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(value)) {
    throw new TypeError('mimetype must be a valid media type')
  }
  if (kind === 'video' && value !== 'video/mp4') throw new TypeError('video mimetype must be video/mp4')
}

function extractContent(rawMessage) {
  const message = unwrapMessage(rawMessage)
  if (!message) return null

  const text = message.conversation
    ?? message.extendedTextMessage?.text
    ?? message.imageMessage?.caption
    ?? message.videoMessage?.caption
    ?? message.documentMessage?.caption
    ?? message.buttonsResponseMessage?.selectedDisplayText
    ?? message.listResponseMessage?.title
    ?? message.templateButtonReplyMessage?.selectedDisplayText
    ?? message.interactiveResponseMessage?.body?.text
    ?? message.interactiveMessage?.body?.text
    ?? null

  const mediaEntries = [
    ['image', message.imageMessage],
    ['video', message.videoMessage],
    ['audio', message.audioMessage],
    ['document', message.documentMessage],
    ['sticker', message.stickerMessage]
  ]
  const mediaEntry = mediaEntries.find(([, value]) => value)
  const mediaType = mediaEntry?.[0] ?? null
  const mediaValue = mediaEntry?.[1]
  if (text === null && mediaType === null) return null

  const media = mediaValue
    ? {
        mimetype: boundedString(mediaValue.mimetype, 128, 512),
        fileName: typeof mediaValue.fileName === 'string' ? sanitizeFileName(mediaValue.fileName) : null
      }
    : null

  return {
    text: boundedString(text, 8000, MAX_STORED_TEXT_BYTES),
    mediaType,
    media,
    ptt: message.audioMessage?.ptt === true
  }
}

function quotedIncomingMessage(source) {
  const media = source.media && typeof source.media === 'object' ? source.media : {}
  const metadata = {
    ...(typeof media.mimetype === 'string' ? { mimetype: media.mimetype } : {}),
    ...(typeof source.text === 'string' ? { caption: source.text } : {})
  }
  let message
  if (source.mediaType === 'image') message = { imageMessage: metadata }
  else if (source.mediaType === 'video') message = { videoMessage: metadata }
  else if (source.mediaType === 'audio') {
    message = { audioMessage: { ...(typeof media.mimetype === 'string' ? { mimetype: media.mimetype } : {}), ptt: source._ptt === true } }
  } else if (source.mediaType === 'document') {
    message = {
      documentMessage: {
        ...metadata,
        ...(typeof media.fileName === 'string' ? { fileName: media.fileName } : {})
      }
    }
  } else {
    message = { conversation: typeof source.text === 'string' ? source.text : '' }
  }
  return {
    key: {
      remoteJid: source.chatId,
      id: source.id,
      fromMe: false,
      ...(GROUP_JID.test(source.chatId) ? { participant: source.senderId } : {})
    },
    message
  }
}

function safeError(error) {
  return {
    name: typeof error?.name === 'string' ? error.name : 'Error',
    statusCode: disconnectStatusCode(error)
  }
}

function disconnectStatusCode(error) {
  const candidates = [
    error?.output?.statusCode,
    error?.data?.statusCode,
    error?.statusCode,
    error?.cause?.output?.statusCode
  ]
  return candidates.find(Number.isFinite) ?? null
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex')
}

function mediaDownloadKey(chatId, messageId) {
  return createHash('sha256').update(chatId).update('\0').update(messageId).digest('hex')
}

function decodeImageBase64(imageBase64) {
  if (
    typeof imageBase64 !== 'string'
    || imageBase64.length < 4
    || imageBase64.length > MAX_IMAGE_BASE64_LENGTH
    || imageBase64.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(imageBase64)
  ) {
    throw new TypeError('imageBase64 must be non-empty standard base64')
  }
  const padding = imageBase64.endsWith('==') ? 2 : imageBase64.endsWith('=') ? 1 : 0
  if ((imageBase64.length / 4) * 3 - padding > MAX_IMAGE_BYTES) {
    throw new TypeError('imageBase64 must decode to at most 5 MiB')
  }
  const image = Buffer.from(imageBase64, 'base64')
  if (image.length === 0 || image.length > MAX_IMAGE_BYTES || image.toString('base64') !== imageBase64) {
    throw new TypeError('imageBase64 must decode to at most 5 MiB')
  }
  return image
}

function imageMimeType(image) {
  if (image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png'
  }
  if (image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) {
    return 'image/jpeg'
  }
  if (image.length >= 12 && image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  throw new TypeError('imageBase64 must contain a PNG, JPEG, or WebP image')
}

function mp4BoxAt(data, offset, limit) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 8 > limit) return null
  const size32 = data.readUInt32BE(offset)
  let headerSize = 8
  let size
  if (size32 === 0) {
    size = limit - offset
  } else if (size32 === 1) {
    if (offset + 16 > limit) return null
    const size64 = data.readBigUInt64BE(offset + 8)
    if (size64 > BigInt(Number.MAX_SAFE_INTEGER)) return null
    headerSize = 16
    size = Number(size64)
  } else {
    size = size32
  }
  if (size < headerSize || size > limit - offset) return null
  return {
    type: data.toString('ascii', offset + 4, offset + 8),
    dataStart: offset + headerSize,
    end: offset + size
  }
}

function mp4DurationSeconds(data) {
  let topOffset = 0
  while (topOffset < data.length) {
    const topBox = mp4BoxAt(data, topOffset, data.length)
    if (!topBox) return null
    if (topBox.type === 'moov') {
      let childOffset = topBox.dataStart
      while (childOffset < topBox.end) {
        const childBox = mp4BoxAt(data, childOffset, topBox.end)
        if (!childBox) return null
        if (childBox.type === 'mvhd') {
          const version = data[childBox.dataStart]
          let timescale
          let duration
          if (version === 0 && childBox.dataStart + 20 <= childBox.end) {
            timescale = data.readUInt32BE(childBox.dataStart + 12)
            duration = BigInt(data.readUInt32BE(childBox.dataStart + 16))
            if (duration === 0xffffffffn) return null
          } else if (version === 1 && childBox.dataStart + 32 <= childBox.end) {
            timescale = data.readUInt32BE(childBox.dataStart + 20)
            duration = data.readBigUInt64BE(childBox.dataStart + 24)
            if (duration === 0xffffffffffffffffn) return null
          } else {
            return null
          }
          if (timescale === 0 || duration === 0n) return null
          const seconds = (duration + BigInt(timescale) - 1n) / BigInt(timescale)
          return seconds <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(seconds) : null
        }
        childOffset = childBox.end
      }
      return null
    }
    topOffset = topBox.end
  }
  return null
}

function newMessageId() {
  return randomBytes(16).toString('hex').toUpperCase()
}

function credentialsArePaired(authState) {
  return Boolean(authState?.creds?.registered || authState?.creds?.me?.id)
}

function unconfiguredOwnerIdentities() {
  return { valid: false, ownerIds: new Set(), allowOwnerGroups: false, mentionOnlyGroupIds: new Set() }
}

async function loadOwnerIdentities(file) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    const fileStat = await handle.stat()
    if (!fileStat.isFile() || fileStat.size > 4096 || (fileStat.mode & 0o777) !== 0o600) {
      return unconfiguredOwnerIdentities()
    }
    const parsed = JSON.parse(await handle.readFile('utf8'))
    const keys = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.keys(parsed).sort()
      : []
    const allowedKeys = new Set(['allowOwnerGroups', 'mentionOnlyGroupIds', 'ownerIds', 'version'])
    if (
      keys.length < 2
      || keys.length > 4
      || keys.some((key) => !allowedKeys.has(key))
      || !keys.includes('ownerIds')
      || !keys.includes('version')
      || parsed.version !== OWNER_IDENTITIES_VERSION
      || !Array.isArray(parsed.ownerIds)
      || parsed.ownerIds.length > MAX_OWNER_IDENTITIES
      || parsed.ownerIds.some((ownerId) => typeof ownerId !== 'string' || !LID_JID.test(ownerId))
      || new Set(parsed.ownerIds).size !== parsed.ownerIds.length
      || (parsed.allowOwnerGroups !== undefined && typeof parsed.allowOwnerGroups !== 'boolean')
      || (parsed.mentionOnlyGroupIds !== undefined && (
        !Array.isArray(parsed.mentionOnlyGroupIds)
        || parsed.mentionOnlyGroupIds.length > 10
        || parsed.mentionOnlyGroupIds.some((chatId) => typeof chatId !== 'string' || !GROUP_JID.test(chatId))
        || new Set(parsed.mentionOnlyGroupIds).size !== parsed.mentionOnlyGroupIds.length
      ))
    ) {
      return unconfiguredOwnerIdentities()
    }
    return {
      valid: true,
      ownerIds: new Set(parsed.ownerIds),
      allowOwnerGroups: parsed.allowOwnerGroups === true,
      mentionOnlyGroupIds: new Set(parsed.mentionOnlyGroupIds ?? [])
    }
  } catch {
    return unconfiguredOwnerIdentities()
  } finally {
    await handle?.close().catch(() => {})
  }
}

function senderRoleForMessage(message, ownerIds) {
  const chatId = normalizeIdentityJid(message?.chatId)
  const senderId = normalizeIdentityJid(message?.senderId)
  return message?.direction === 'incoming'
    && message?.fromMe === false
    && chatId !== null
    && chatId === senderId
    && ownerIds.has(senderId)
    ? 'owner'
    : 'untrusted'
}

class BoundedJsonStore {
  constructor({ dataDir, maxMessages, retentionDays }) {
    this.file = join(dataDir, 'store.json')
    this.maxMessages = maxMessages
    this.maxChats = Math.min(maxMessages, 1000)
    this.maxIdempotency = Math.min(maxMessages, 2000)
    this.retentionMs = retentionDays * 24 * 60 * 60 * 1000
    this.data = { version: STORE_VERSION, messages: [], chats: {}, idempotency: {}, mediaDownloads: {} }
  }

  async load() {
    let parsed
    try {
      parsed = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw new Error('Unable to read message store', { cause: error })
    }
    if (
      parsed?.version !== STORE_VERSION
      || !Array.isArray(parsed.messages)
      || typeof parsed.chats !== 'object'
      || typeof parsed.idempotency !== 'object'
      || (parsed.mediaDownloads !== undefined && (
        typeof parsed.mediaDownloads !== 'object'
        || parsed.mediaDownloads === null
        || Array.isArray(parsed.mediaDownloads)
      ))
    ) {
      throw new Error('Unsupported or malformed message store')
    }
    let migrated = parsed.mediaDownloads === undefined
    parsed.mediaDownloads ??= {}
    for (const message of parsed.messages) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) continue
      if (message._mediaDownload && typeof message._mediaDownload === 'object' && !Array.isArray(message._mediaDownload)) {
        if (typeof message.chatId === 'string' && typeof message.id === 'string') {
          parsed.mediaDownloads[mediaDownloadKey(message.chatId, message.id)] = message._mediaDownload
        }
      }
      if (Object.hasOwn(message, '_mediaDownload')) {
        delete message._mediaDownload
        migrated = true
      }
    }
    this.data = parsed
    const messageCount = this.data.messages.length
    const mediaKeysBeforePrune = Object.keys(this.data.mediaDownloads).sort().join('\n')
    this.prune()
    if (Object.keys(this.data.mediaDownloads).sort().join('\n') !== mediaKeysBeforePrune) migrated = true
    return migrated || messageCount !== this.data.messages.length
  }

  prune(data = this.data) {
    const cutoff = Date.now() - this.retentionMs
    data.messages = data.messages
      .filter((message) => Number.isFinite(message.timestamp) && message.timestamp > cutoff)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, this.maxMessages)

    const chats = Object.values(data.chats)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, this.maxChats)
    data.chats = Object.fromEntries(chats.map((chat) => [chat.id, chat]))

    const idempotency = Object.values(data.idempotency)
      .filter((entry) => entry.createdAt >= cutoff)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, this.maxIdempotency)
    data.idempotency = Object.fromEntries(idempotency.map((entry) => [entry.key, entry]))

    const mediaKeys = new Set(data.messages.map((message) => mediaDownloadKey(message.chatId, message.id)))
    data.mediaDownloads = Object.fromEntries(Object.entries(data.mediaDownloads ?? {})
      .filter(([key, descriptor]) => mediaKeys.has(key) && descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor)))
  }

  async persist(data = this.data) {
    const next = { ...data }
    this.prune(next)
    const temporary = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(next)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      await chmod(temporary, 0o600)
      await rename(temporary, this.file)
      this.data = next
    } catch (error) {
      await unlink(temporary).catch(() => {})
      throw error
    }
  }

  putMessage(message, chatName, data = this.data) {
    const duplicate = data.messages.findIndex((item) => item.id === message.id && item.chatId === message.chatId)
    if (duplicate >= 0) data.messages[duplicate] = message
    else data.messages.unshift(message)
    const existing = data.chats[message.chatId]
    data.chats[message.chatId] = {
      id: message.chatId,
      name: chatName || existing?.name || null,
      updatedAt: message.timestamp,
      lastMessage: message.text?.slice(0, 160) || (message.mediaType ? `[${message.mediaType}]` : null)
    }
    return duplicate < 0
  }

  async storeIncoming(message, chatName, descriptor) {
    const next = {
      ...this.data,
      messages: [...this.data.messages],
      chats: { ...this.data.chats },
      mediaDownloads: { ...this.data.mediaDownloads }
    }
    const inserted = this.putMessage(message, chatName, next)
    if (descriptor) next.mediaDownloads[mediaDownloadKey(message.chatId, message.id)] = descriptor
    await this.persist(next)
    return inserted
  }

  putChat(chat) {
    const existing = this.data.chats[chat.id]
    this.data.chats[chat.id] = {
      id: chat.id,
      name: chat.name ?? existing?.name ?? null,
      updatedAt: chat.updatedAt ?? existing?.updatedAt ?? Date.now(),
      lastMessage: existing?.lastMessage ?? null
    }
  }

  deleteChats(chatIds) {
    for (const chatId of chatIds) delete this.data.chats[chatId]
  }

  listChats(limit) {
    return Object.values(this.data.chats)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((chat) => ({ ...chat }))
  }

  getMessages(chatId, limit, before, cutoff = Date.now() - this.retentionMs) {
    let messages = this.data.messages.filter((message) => message.chatId === chatId && message.timestamp > cutoff)
    if (before !== undefined && before !== null && before !== '') {
      const index = messages.findIndex((message) => message.id === before)
      if (index >= 0) {
        messages = messages.slice(index + 1)
      } else {
        const numeric = Number(before)
        let cursor
        if (Number.isFinite(numeric) && numeric > 0) cursor = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric
        else if (typeof before === 'string') cursor = Date.parse(before)
        if (!Number.isFinite(cursor)) throw new TypeError('before must be a message ID or timestamp')
        messages = messages.filter((message) => message.timestamp < cursor)
      }
    }
    return messages.slice(0, limit).map((message) => ({ ...message }))
  }

  findTextMessage(key) {
    const message = this.data.messages.find((item) => item.id === key?.id && item.chatId === key?.remoteJid)
    return message?.text ? { conversation: message.text } : undefined
  }

  getMediaDownload(chatId, messageId) {
    return this.data.mediaDownloads[mediaDownloadKey(chatId, messageId)] ?? null
  }
}

export class WhatsAppBridge extends EventEmitter {
  constructor({
    dataDir,
    logger,
    ownerOnly = false,
    maxMessages = 2000,
    retentionDays = 7,
    socketFactory,
    authStateFactory,
    downloadContentFromMessage,
    transcriber = null,
    disconnectReason,
    reconnectDelayMs = 1000,
    reconnectMaxDelayMs = 30000
  } = {}) {
    super()
    if (typeof dataDir !== 'string' || dataDir.length === 0) throw new TypeError('dataDir is required')
    assertPositiveInteger(maxMessages, 'maxMessages')
    assertPositiveInteger(retentionDays, 'retentionDays')
    assertPositiveInteger(reconnectDelayMs, 'reconnectDelayMs')
    assertPositiveInteger(reconnectMaxDelayMs, 'reconnectMaxDelayMs')

    this.dataDir = resolve(dataDir)
    this.authDir = join(this.dataDir, 'auth')
    this.ownerOnly = ownerOnly
    this.ownerIdentitiesFile = join(this.dataDir, 'owner-identities.json')
    this.accessPolicyFile = join(this.dataDir, 'access-policy.json')
    this.logger = logger
    this.maxMessages = maxMessages
    this.retentionDays = retentionDays
    this.socketFactory = socketFactory
    this.authStateFactory = authStateFactory
    this.downloadContentFromMessage = downloadContentFromMessage
    this.transcriber = ownerOnly ? transcriber : null
    this.incomingQueues = new Map()
    this.voiceWork = new Map()
    this.voiceResults = new Map()
    this.disconnectReason = disconnectReason
    this.reconnectDelayMs = reconnectDelayMs
    this.reconnectMaxDelayMs = reconnectMaxDelayMs

    this.store = new BoundedJsonStore({ dataDir: this.dataDir, maxMessages, retentionDays })
    this.status = 'stopped'
    this.account = null
    this.qr = null
    this.paired = false
    this.feedback = new Map()
    this.socket = null
    this.authState = null
    this.saveCreds = null
    this.started = false
    this.generation = 0
    this.reconnectAttempt = 0
    this.reconnectTimer = null
    this.retentionTimer = null
    this.mutationQueue = Promise.resolve()
    this.sendQueue = Promise.resolve()
    this.authSaveQueue = Promise.resolve()
    this.consoleMutationQueue = Promise.resolve()
    this.ownerIdentities = unconfiguredOwnerIdentities()
    this.accessPolicy = {
      valid: true,
      userLevels: new Map(),
      userProfiles: new Map(),
      conversations: new Map(),
      roomLevels: new Map(),
      autoReplyEnabled: true,
      groupRepliesAfter: null,
      privateRepliesAfter: null
    }
    this.groupMetadataCache = new Map()
    this.rosterVersions = new Map()
    this.ownerAddresses = new Map()
    this.botIdentityIds = new Set()
  }

  async start() {
    if (this.started) return this.getStatus()
    this.started = true
    this.status = 'starting'
    try {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
      await chmod(this.dataDir, 0o700)
      await mkdir(this.authDir, { recursive: true, mode: 0o700 })
      await chmod(this.authDir, 0o700)
      this.ownerIdentities = await loadOwnerIdentities(this.ownerIdentitiesFile)
      this.accessPolicy = await loadAccessPolicy(this.accessPolicyFile, this.ownerIdentities.ownerIds)
      const storeMigrated = await this.store.load()
      if (storeMigrated) await this.store.persist()
      await this._loadDependencies()
      const auth = await this.authStateFactory(this.authDir)
      this.authState = auth.state
      this.saveCreds = auth.saveCreds
      this.paired = credentialsArePaired(auth.state)
      await this._hardenAuthFiles()
      await this._connect()
      this._scheduleRetention()
      return this.getStatus()
    } catch (error) {
      this.started = false
      this.status = 'stopped'
      throw error
    }
  }

  async stop() {
    this._clearFeedback()
    this.started = false
    this.status = 'stopped'
    this.qr = null
    this.generation += 1
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    clearTimeout(this.retentionTimer)
    this.retentionTimer = null
    this.groupMetadataCache.clear()
    const socket = this.socket
    this.socket = null
    try {
      if (socket?.end) await socket.end(new Error('Bridge stopped'))
      else if (socket?.ws?.close) socket.ws.close()
    } catch (error) {
      this._logError('Failed to close WhatsApp socket cleanly', error)
    }
    await Promise.allSettled([this.mutationQueue, this.sendQueue, this.authSaveQueue, this.consoleMutationQueue])
    return this.getStatus()
  }

  getStatus() {
    return {
      status: this.status,
      account: this.account ? { ...this.account } : null,
      paired: this.paired,
      owner: {
        valid: this.ownerIdentities.valid,
        count: this.ownerIdentities.ownerIds.size,
        directMessagesOnly: true,
        allowOwnerGroups: this.ownerIdentities.allowOwnerGroups
      },
      permissions: {
        mode: 'rules_only',
        valid: this.accessPolicy.valid,
        defaultLevel: 'L5',
        ownerLevel: 'L1',
        groupRepliesAfter: this.accessPolicy.groupRepliesAfter
      }
    }
  }

  getQr() {
    return this.qr
  }

  getConsoleState() {
    const users = [
      ...[...this.ownerIdentities.ownerIds].sort().map((id) => ({
        id,
        displayName: id,
        whatsappId: id,
        instagramUsername: null,
        isOwner: true,
        level: 'L1',
        identityState: 'owner_configured'
      })),
      ...[...this.accessPolicy.userLevels.entries()]
        .filter(([id]) => !this.ownerIdentities.ownerIds.has(id))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([id, level]) => {
          const profile = this.accessPolicy.userProfiles.get(id)
          return {
            id,
            displayName: profile?.displayName ?? id,
            whatsappId: id,
            instagramUsername: profile?.instagramUsername ?? null,
            isOwner: false,
            level,
            identityState: 'configured'
          }
        })
    ]
    const groupIds = new Set([
      ...this.accessPolicy.roomLevels.keys(),
      ...this.ownerIdentities.mentionOnlyGroupIds,
      ...Object.keys(this.store.data.chats).filter((id) => GROUP_JID.test(id))
    ])
    const groups = [...groupIds].sort().map((id) => ({
      id,
      name: this.store.data.chats[id]?.name ?? null,
      level: this.accessPolicy.roomLevels.get(id) ?? 'L5',
      mentionOnly: this.ownerIdentities.mentionOnlyGroupIds.has(id)
    }))
    return {
      channels: {
        whatsapp: {
          status: this.status,
          paired: this.paired,
          account: this.account ? { ...this.account } : null,
          autoReplyEnabled: this.accessPolicy.autoReplyEnabled,
          ownerGroupsAllowed: this.ownerIdentities.allowOwnerGroups,
          mentionOnlyGroupIds: [...this.ownerIdentities.mentionOnlyGroupIds].sort()
        },
        instagram: { status: 'not_configured', available: false }
      },
      permissions: {
        valid: this.accessPolicy.valid,
        defaultLevel: 'L5',
        mode: 'rules_only'
      },
      users,
      groups,
      ...(this.ownerOnly ? { whatsappConversations: this._consoleConversations() } : {}),
      revision: accessPolicyRevision(this.accessPolicy)
    }
  }

  _consoleConversations() {
    const { conversations, userProfiles } = this.accessPolicy
    const chats = new Map()
    for (const id of new Set([...Object.keys(this.store.data.chats), ...conversations.keys()])) {
      if (this.ownerIdentities.ownerIds.has(id) || !(GROUP_JID.test(id) || normalizeIdentityJid(id))) continue
      const rule = conversationRule(this.accessPolicy, id)
      chats.set(id, {
        id, name: this.store.data.chats[id]?.name || userProfiles.get(id)?.displayName || id,
        group: GROUP_JID.test(id), mode: rule?.mode ?? 'off',
        selected: [...(rule?.members ?? [])], participants: new Map()
      })
    }
    for (const message of this.store.data.messages) {
      const chat = chats.get(message.chatId)
      const sender = normalizeIdentityJid(message.senderId)
      if (!chat?.group || !sender || message.fromMe || chat.participants.has(sender)) continue
      chat.participants.set(sender, userProfiles.get(sender)?.displayName || message.pushName || '')
    }
    return [...chats.values()].map(chat => {
      for (const id of chat.selected) if (!chat.participants.has(id)) chat.participants.set(id, '')
      return { ...chat, participants: [...chat.participants].map(([id, name]) => ({ id, name })) }
    })
  }

  async updateConsoleSettings(settings = {}) {
    const operation = this.consoleMutationQueue.then(() => this._updateConsoleSettingsLocked(settings))
    this.consoleMutationQueue = operation.catch(() => {})
    return operation
  }

  async _updateConsoleSettingsLocked({ revision, action, user, userId, enabled, chatId, level, mode, members } = {}) {
    if (!this.started) throw consoleError('WhatsApp bridge is not started', 503)
    if (!this.accessPolicy.valid) throw consoleError('Access policy is invalid', 409)
    if (typeof revision !== 'string' || revision !== accessPolicyRevision(this.accessPolicy)) {
      throw consoleError('Console state revision conflict', 409)
    }
    const next = {
      ...this.accessPolicy,
      userLevels: new Map(this.accessPolicy.userLevels),
      userProfiles: new Map([...this.accessPolicy.userProfiles].map(([id, profile]) => [id, { ...profile }])),
      roomLevels: new Map(this.accessPolicy.roomLevels)
    }

    if (action === 'save-user') {
      const profile = consoleProfile(user)
      if (profile.hasId && profile.id === null) throw consoleError('user.id is invalid')
      if (this.ownerIdentities.ownerIds.has(profile.id) || this.ownerIdentities.ownerIds.has(profile.whatsappId)) {
        throw consoleError('Owner identity cannot be changed', 403)
      }
      if (profile.hasId) {
        if (!next.userLevels.has(profile.id)) throw consoleError('Configured user was not found', 404)
        if (profile.id !== profile.whatsappId) throw consoleError('WhatsApp identity is immutable', 409)
      } else if (next.userLevels.has(profile.whatsappId)) {
        throw consoleError('Configured user already exists', 409)
      }
      next.userLevels.set(profile.whatsappId, profile.level)
      next.userProfiles.set(profile.whatsappId, {
        displayName: profile.displayName,
        instagramUsername: profile.instagramUsername
      })
    } else if (action === 'delete-user') {
      const id = normalizeConsoleWhatsAppId(userId)
      if (!id) throw consoleError('userId is invalid')
      if (this.ownerIdentities.ownerIds.has(id)) throw consoleError('Owner identity cannot be deleted', 403)
      if (!next.userLevels.has(id)) throw consoleError('Configured user was not found', 404)
      next.userLevels.delete(id)
      next.userProfiles.delete(id)
    } else if (action === 'set-replies') {
      if (typeof enabled !== 'boolean') throw consoleError('enabled must be a boolean')
      if (enabled && !next.autoReplyEnabled) {
        const activation = Date.now()
        next.groupRepliesAfter = activation
        next.privateRepliesAfter = activation
      }
      next.autoReplyEnabled = enabled
    } else if (action === 'save-conversation' && this.ownerOnly) {
      const chat = this._consoleConversations().find(item => item.id === chatId)
      if (!chat) throw consoleError('Conversation inconnue')
      next.conversations = new Map(next.conversations)
      if (mode === 'off' && !chat.group) {
        next.conversations.delete(chatId)
      } else {
        if (!this.ownerIdentities.valid || !this.ownerIdentities.ownerIds.size) throw consoleError('Propriétaire requis', 403)
        const rule = { mode, after: Date.now(), members }
        const known = new Set(chat.participants.map(item => item.id))
        if (!validConversation(chatId, rule) || members?.some(id => !known.has(id))) {
          throw consoleError('Sélection de participants invalide')
        }
        next.conversations.set(chatId, rule)
      }
    } else if (action === 'save-group') {
      const id = normalizeTransportJid(chatId)
      if (!id || !GROUP_JID.test(id)) throw consoleError('chatId must be a WhatsApp group JID')
      if (!['L2', 'L3', 'L4', 'L5'].includes(level)) throw consoleError('level must be L2, L3, L4, or L5')
      next.roomLevels.set(id, level)
    } else {
      throw consoleError('Unknown console action')
    }

    this.accessPolicy = await persistAccessPolicy(
      this.accessPolicyFile,
      next,
      this.ownerIdentities.ownerIds
    )
    if (!this.accessPolicy.autoReplyEnabled) this._clearFeedback()
    // A new setting invalidates the pending requests of this conversation.
    else if (action === 'save-conversation' && this.feedback.has(chatId)) this._clearChatFeedback(chatId, this.feedback.get(chatId))
    return this.getConsoleState()
  }

  listChats({ limit = 50 } = {}) {
    const count = parseLimit(limit, 50, 200)
    if (!this.ownerOnly) return this.store.listChats(count)
    return this.store.listChats(this.store.maxChats)
      .filter(chat => this._canReadDirect(chat.id) || this._groupIsOpen(chat.id))
      // Group text is read only through the group tools.
      .map(chat => GROUP_JID.test(chat.id) ? { ...chat, lastMessage: null } : chat)
      .slice(0, count)
  }

  _canReadDirect(chatId) {
    // Bootstrap reads are available only while no owner or conversation rule is configured.
    if (!this.ownerIdentities.valid || GROUP_JID.test(chatId)) return false
    return this.ownerIdentities.ownerIds.has(chatId)
      || (!this.ownerIdentities.ownerIds.size && !this.accessPolicy.conversations.size && this.accessPolicy.valid)
  }

  getMessages({ chatId, limit = 30, before, sourceMessageId } = {}) {
    assertChatId(chatId)
    if (this.ownerOnly && sourceMessageId !== undefined && this.ownerIdentities.ownerIds.has(chatId)
      && this._canReadDirect(chatId)) return this._ownerContext(chatId, sourceMessageId, limit, before)
    if (this.ownerOnly && (sourceMessageId !== undefined || !this._canReadDirect(chatId))) {
      return this._conversationContext(chatId, sourceMessageId, limit, before)
    }
    return this.store.getMessages(chatId, parseLimit(limit, 30, 200), before)
      .map((message) => this._messageView(message))
  }

  // The container never grants owner privileges through a conversation rule.
  _conversationAllows(message, { pendingMention = false } = {}) {
    const { chatId, senderId, timestamp } = message
    const rule = conversationRule(this.accessPolicy, chatId)
    if (!this.ownerOnly || !this.ownerIdentities.valid || !this.ownerIdentities.ownerIds.size
      || !this.accessPolicy.valid || !this.accessPolicy.autoReplyEnabled || !rule
      || message.fromMe !== false || message.direction !== 'incoming'
      || message._activation !== rule.after || timestamp <= rule.after
      || timestamp <= Date.now() - this.store.retentionMs) return false
    if (rule.mode === 'private') return senderId === chatId && timestamp > (this.accessPolicy.privateRepliesAfter ?? 0)
    const actor = normalizeIdentityJid(senderId)
    return !!actor && timestamp > (this.accessPolicy.groupRepliesAfter ?? 0)
      && this._ruleAcceptsSender(rule, message, actor, pendingMention)
      && (pendingMention
        ? message._mentionedJids?.length > 0 && !message._nonJidMentions
        : this._groupMessageAddressesBot(chatId, message))
  }

  _ruleAcceptsSender(rule, message, actor, pending) {
    if (rule.mode === 'owner') {
      const { ownerIds } = this.ownerIdentities
      if (ownerIds.has(actor) || this._ownerListedAs(message.chatId, actor)) return true
      // The owner is known by LID. A sender writing from a phone number stays
      // provisional until the current member list links it to that LID. The LID
      // saved with the message can only rule the owner out.
      const lids = storedIdentities(message).filter(id => id.endsWith('@lid'))
      return pending && !actor.endsWith('@lid') && (!lids.length || lids.some(id => ownerIds.has(id)))
    }
    return ['all', 'open'].includes(rule.mode) || (rule.mode === 'selected' && rule.members.includes(actor))
  }

  // The returned check fails once the connection or the group members changed.
  _groupGuard(chatId) {
    const { socket } = this
    const roster = this._rosterVersion(chatId)
    return () => {
      if (socket !== this.socket || this.status !== 'connected' || roster !== this._rosterVersion(chatId)) {
        throw groupError('Group access changed, try again')
      }
    }
  }

  // Never saved with a message: a phone number may later belong to another member.
  _rememberOwner(chatId, members) {
    const { ownerIds } = this.ownerIdentities
    const addresses = members.filter(row => row.some(id => ownerIds.has(id))).flat()
      .filter(id => members.filter(row => row.includes(id)).length === 1)
    this.ownerAddresses.set(chatId, { socket: this.socket, roster: this._rosterVersion(chatId), ownerIds, addresses })
  }

  _ownerListedAs(chatId, id) {
    const known = this.ownerAddresses.get(chatId)
    return known?.socket === this.socket && known.roster === this._rosterVersion(chatId)
      && known.ownerIds === this.ownerIdentities.ownerIds && known.addresses.includes(id)
  }

  async _resolveBotAliases() {
    const socket = this.socket
    this._refreshBotIdentitySeeds()
    const aliases = await this._identityAliases(this.botIdentityIds, { propagateFailure: true })
    if (socket !== this.socket) throw new Error('WhatsApp connection changed during alias lookup')
    this.botIdentityIds = aliases
  }

  // Returns the addresses of each current member, or false when access is denied.
  async _currentParticipants(message) {
    if (!this._conversationAllows(message, { pendingMention: true })) return false
    if (!GROUP_JID.test(message.chatId)) return []
    const { socket } = this
    if (!socket || this.status !== 'connected') throw new Error('WhatsApp is not connected')
    const check = this._groupGuard(message.chatId)
    if (!this._groupMessageAddressesBot(message.chatId, message)) await this._resolveBotAliases()
    check()
    if (!this._groupMessageAddressesBot(message.chatId, message)) return false
    const metadata = await socket.groupMetadata(message.chatId)
    check()
    if (metadata?.id !== message.chatId || !Array.isArray(metadata.participants)) return false
    const participants = memberAddresses(metadata)
    this._rememberOwner(message.chatId, participants)
    if (!senderIsListed(message, participants)) return false
    const ids = new Set(participants.flat())
    if (![...this.botIdentityIds].some(id => ids.has(id))) {
      await this._resolveBotAliases()
      check()
    }
    return this._conversationAllows(message) && [...this.botIdentityIds].some(id => ids.has(id)) ? participants : false
  }

  // History up to the source: a newer cursor still starts the page at the source.
  _sourcePage(source, limit, before, cutoff) {
    const count = parseLimit(limit, 30, 200)
    const page = this.store.getMessages(source.chatId, Infinity, before, cutoff)
    const start = Math.max(page.findIndex(message => message.id === source.id), 0)
    return page.slice(start, start + count)
  }

  async _ownerContext(chatId, sourceMessageId, limit, before) {
    // One cutoff for both checks, so the source cannot expire between them.
    const cutoff = Date.now() - this.store.retentionMs
    const source = this.store.data.messages.find(item => item.chatId === chatId && item.id === sourceMessageId)
    if (!source || source.timestamp <= cutoff
      || senderRoleForMessage(source, this.ownerIdentities.ownerIds) !== 'owner') {
      throw new Error('Conversation context unavailable')
    }
    return this._sourcePage(source, limit, before, cutoff).map(message => {
      const view = this._messageView(message)
      return { ...view, replyAllowed: view.replyAllowed && message.id === source.id }
    })
  }

  async _conversationContext(chatId, sourceMessageId, limit, before) {
    if (!sourceMessageId || this.ownerIdentities.ownerIds.has(chatId)) throw new Error('Conversation context unavailable')
    const source = this.store.data.messages.find(item => item.chatId === chatId && item.id === sourceMessageId)
    const members = source && await this._currentParticipants(source)
    // One cutoff for both checks, so the source cannot expire between them.
    const cutoff = Date.now() - this.store.retentionMs
    if (!members || source.timestamp <= cutoff || !this._conversationAllows(source)
      || this.store.data.idempotency[`dot-auto:${source.id}`]?.status === 'sent') {
      throw new Error('Conversation context unavailable')
    }
    const messages = this._sourcePage(source, limit, before, cutoff)
    const requested = this._requestedVoice(source)
    const own = requested && this._sameSender(source, requested, members)
    // Without a quote, the note stays linked only while it is the requester's own.
    const voice = own || !source._voiceCandidates ? requested : null
    // Kept out of the list when older than the page, so its last item stays the cursor.
    const apart = voice && !messages.some(message => message.id === voice.id)
    return messages.map(message => ({
      ...this._messageView(message, { groupAllowed: GROUP_JID.test(chatId) }),
      ...(voice && message.id === source.id ? {
        voiceMessageId: voice.id,
        voiceFromRequester: own,
        ...(apart ? { voiceMessage: { ...this._messageView(voice, { groupAllowed: GROUP_JID.test(chatId) }), replyAllowed: false } } : {})
      } : {}),
      // Read from the console setting, never from a message.
      ...(message.id === source.id && GROUP_JID.test(chatId)
        ? { groupOpen: conversationRule(this.accessPolicy, chatId).mode === 'open' } : {}),
      replyAllowed: message.id === source.id && message.fromMe === false
    }))
  }

  _findMessage(chatId, id) {
    return this.store.data.messages.find((message) => message.chatId === chatId && message.id === id)
  }

  _usableVoice(message) {
    return message?.mediaType === 'audio' && message._ptt === true && message.direction === 'incoming'
      && message.fromMe === false && message.timestamp > Date.now() - this.store.retentionMs
  }

  // Voice notes leave the server only for an authorized request: the owner's
  // own private note, the note a group mention quotes, or one of the candidates
  // below. They are fixed when the request is stored, so messages arriving later
  // cannot change them.
  _voiceTarget(source) {
    if (!this.transcriber) return null
    const { chatId } = source
    if (this.ownerIdentities.ownerIds.has(chatId)) return this._usableVoice(source) ? source.id : null
    if (!GROUP_JID.test(chatId) || source._activation === undefined || !source._replyTo) return null
    const quoted = this._findMessage(chatId, source._replyTo.id)
    return this._usableVoice(quoted) ? quoted.id : null
  }

  // Without a quote, the sender's own latest recent note is part of the context
  // and Dot decides whether the request is about it. The notes are listed when
  // the request is stored; their authors are compared only before delivery.
  _voiceCandidates({ chatId, timestamp, _activation, _replyTo }) {
    if (!this.transcriber || !GROUP_JID.test(chatId) || _activation === undefined || _replyTo) return []
    return this.store.data.messages.filter((message) => message.chatId === chatId && this._usableVoice(message)
      && message.timestamp <= timestamp && message.timestamp >= timestamp - VOICE_LOOKBACK_MS).map(({ id }) => id)
  }

  // Chosen again on every check until the single transcription attempt, so the
  // choice always follows the members just read from WhatsApp.
  _settleVoice({ chatId, id }, members) {
    return this._queueStoreWrite(() => {
      const source = this._findMessage(chatId, id)
      if (!source?._voiceCandidates || source._voice?.attempted) return
      const voiceId = source._voiceCandidates.find((candidateId) => {
        const candidate = this._findMessage(chatId, candidateId)
        return this._usableVoice(candidate) && this._sameSender(source, candidate, members)
      })
      if (voiceId === source._voice?.id) return
      const { _voice, ...next } = source
      if (voiceId) next._voice = { id: voiceId }
      return this.store.persist({
        ...this.store.data,
        messages: this.store.data.messages.map((message) => message === source ? next : message)
      })
    })
  }

  // Two addresses are one person only if the messages themselves or the current
  // member list say so. A note linked to another listed member, or carrying
  // another LID, never matches: a phone number may have changed hands.
  _sameSender(source, voice, members) {
    const senderId = normalizeIdentityJid(source.senderId)
    const sourceIds = storedIdentities(source)
    const voiceIds = storedIdentities(voice)
    const [sourceLids, voiceLids] = [sourceIds, voiceIds].map((ids) => ids.filter((id) => id.endsWith('@lid')))
    if (sourceLids.length && voiceLids.length && !voiceLids.some((id) => sourceLids.includes(id))) return false
    const linked = (identities) => identities.some((id) => voiceIds.includes(id))
    // A phone number listed for several members designates nobody without the LID.
    const listed = members.filter((identities) => identities.includes(senderId))
    const rows = listed.length > 1 ? listed.filter((identities) => identities.some((id) => sourceLids.includes(id))) : listed
    if (listed.length > 1 && rows.length !== 1) return false
    const own = rows[0] ?? []
    if (members.some((identities) => identities !== own && linked(identities))) return false
    return linked(own) || linked(sourceIds)
  }

  _requestedVoice(source) {
    if (!this.transcriber || !source?._voice) return null
    const voice = this._findMessage(source.chatId, source._voice.id)
    return this._usableVoice(voice) ? voice : null
  }

  // The wait is bounded, so a note whose delivery was lost stays answerable.
  _awaitsTranscription(message) {
    return !message.transcription && message._voice?.until > Date.now()
      && this.ownerIdentities.ownerIds.has(message.chatId) && this._requestedVoice(message) !== null
  }

  // Without a queued delivery nothing will transcribe the note: stop waiting.
  _releaseVoice({ chatId, id }) {
    return this._queueStoreWrite(() => this.store.persist({
      ...this.store.data,
      messages: this.store.data.messages.map((message) => message.chatId === chatId && message.id === id
        ? { ...message, _voice: { ...message._voice, until: 0 } }
        : message)
    }))
  }

  _prepareVoice(event, voice, isLive) {
    const key = mediaDownloadKey(voice.chatId, voice.id)
    let work = this.voiceWork.get(key)
    if (!work) {
      work = this._transcribeVoice(event, voice, key, isLive).finally(() => this.voiceWork.delete(key))
      this.voiceWork.set(key, work)
    }
    return work
  }

  async _readVoice({ chatId, id }) {
    const voice = this._findMessage(chatId, id)
    const descriptor = voice && this.store.getMediaDownload(chatId, id)
    if (!descriptor || descriptor.seconds > MAX_VOICE_SECONDS || descriptor.fileLength > MAX_VOICE_BYTES) {
      throw new Error('Voice message cannot be transcribed')
    }
    const audio = await this._downloadMedia(voice, descriptor)
    // The declared duration is sender-controlled, so measure the audio itself.
    const seconds = audio.length > MAX_VOICE_BYTES ? null : voiceSeconds(audio)
    if (seconds === null || seconds > MAX_VOICE_SECONDS) throw new Error('Voice message cannot be transcribed')
    return audio
  }

  async _transcribeVoice(event, voice, key, isLive) {
    // A result whose write failed is kept so that a retry never uploads again.
    if (!this.voiceResults.has(key)) {
      let audio = null
      let text = null
      try {
        audio = await this._readVoice(voice)
      } catch (error) {
        this._logError('Voice download failed', error)
      }
      if (audio) {
        // Access or the subscription may have been revoked during the download.
        // Another request waiting for the same note then makes its own attempt.
        let members
        try {
          members = await this._deliveryAllowed({ ...event })
        } catch (error) {
          throw Object.assign(new Error('Permission check failed', { cause: error }), { code: 'EPERMISSIONCHECK' })
        }
        const source = this._findMessage(event.chatId, event.id)
        if (!members || this._requestedVoice(source)?.id !== voice.id
          || (source._voiceCandidates && !this._sameSender(source, voice, members))
          || !isLive()) return
        if (!this.started) throw new Error('WhatsApp bridge is not started')
        try {
          text = boundedString(await this.transcriber(audio), 8000, MAX_STORED_TEXT_BYTES)
        } catch (error) {
          this._logError('Voice transcription failed', error)
        }
      }
      // Leave the durable event queued when the service is stopping.
      if (!this.started) throw new Error('WhatsApp bridge is not started')
      this.voiceResults.set(key, text)
    }
    const text = this.voiceResults.get(key)
    await this._queueStoreWrite(() => this.store.persist({
      ...this.store.data,
      messages: this.store.data.messages.map((message) => {
        if (message.chatId !== voice.chatId) return message
        const next = { ...message }
        if (message.id === event.id) next._voice = { ...message._voice, attempted: true }
        if (message.id === voice.id) {
          next.transcription = text ? 'done' : 'failed'
          if (text) next.text = text
        }
        return next
      })
    }))
    this.voiceResults.delete(key)
  }

  // Returns true, false, or { pending } while a voice note is transcribed. The
  // caller must then wait outside its own locks and ask again before sending.
  // isLive tells whether that caller still needs the delivery.
  async canDeliver(event, isLive = () => true) {
    const check = this._groupGuard(event.chatId)
    const members = await this._deliveryAllowed(event)
    if (!members) return false
    await this._settleVoice(event, members)
    if (GROUP_JID.test(event.chatId)) check()
    const source = this._findMessage(event.chatId, event.id)
    // Settling may wait for the disk: access may have been revoked meanwhile.
    if (!source || !this._replyStillAllowed(source)) return false
    const voice = this._requestedVoice(source)
    // One attempt per request: webhook retries reuse its result.
    if (voice && voice.transcription !== 'done' && !source._voice.attempted) {
      return { pending: this._prepareVoice(event, voice, isLive) }
    }
    if (voice?.id === event.id) {
      const { text, replyAllowed } = this._messageView(source)
      Object.assign(event, { text, replyAllowed })
    }
    // Groups show typing only here, once the current members are verified.
    if (GROUP_JID.test(source.chatId)) this._beginFeedback(this.socket, { remoteJid: source.chatId, id: source.id }, source.timestamp)
    return true
  }

  // Local policy only, without the group member list read from WhatsApp.
  _replyStillAllowed(source, options) {
    if (this.store.data.idempotency[`dot-auto:${source.id}`]?.status === 'sent'
      || !this.accessPolicy.valid || !this.accessPolicy.autoReplyEnabled || source.fromMe !== false) return false
    return senderRoleForMessage(source, this.ownerIdentities.ownerIds) === 'owner'
      ? source.timestamp > (this.accessPolicy.privateRepliesAfter ?? 0)
      : this._conversationAllows(source, options)
  }

  // Returns the current group members, empty for a private chat, or false.
  async _deliveryAllowed(event) {
    const source = this.store.data.messages.find(item => item.chatId === event.chatId && item.id === event.id)
    if (!source || source.senderId !== event.senderId || source.timestamp !== Date.parse(event.timestamp)
      || !this._replyStillAllowed(source, { pendingMention: true })) return false
    if (senderRoleForMessage(source, this.ownerIdentities.ownerIds) === 'owner') return []
    const members = await this._currentParticipants(source)
    if (!members || !this._replyStillAllowed(source)) return false
    // A provisional mention becomes a verified request only at the delivery boundary.
    if (GROUP_JID.test(source.chatId)) {
      Object.assign(event, { groupAllowed: true, mentionsBot: true, replyAllowed: true })
    }
    return members
  }

  async getMedia({ chatId, messageId } = {}) {
    assertChatId(chatId)
    if (typeof messageId !== 'string' || messageId.length < 1 || messageId.length > 256) {
      throw new TypeError('messageId is required')
    }
    if (!this.started || !this.downloadContentFromMessage) throw new Error('WhatsApp bridge is not started')
    if (GROUP_JID.test(chatId)) {
      // The container reads attachments from the owner's private chat only.
      if (this.ownerOnly || !(await this._getGroupAccess(chatId, { fresh: true }))) throw new Error('Media access is not allowed')
    } else if (!this.ownerIdentities.valid || !this.ownerIdentities.ownerIds.has(chatId)) {
      throw new Error('Media access is not allowed')
    }

    const message = this.store.data.messages.find((item) => (
      item.id === messageId
      && item.timestamp > Date.now() - this.store.retentionMs
      && item.chatId === chatId
      && item.direction === 'incoming'
      && item.fromMe === false
      && MEDIA_TYPES.includes(item.mediaType)
    ))
    const descriptor = message && this.store.getMediaDownload(chatId, messageId)
    if (!descriptor) throw new Error('Media is unavailable')
    if (!GROUP_JID.test(chatId) && senderRoleForMessage(message, this.ownerIdentities.ownerIds) !== 'owner') {
      throw new Error('Media access is not allowed')
    }

    return {
      data: await this._downloadMedia(message, descriptor),
      mimetype: message.media?.mimetype ?? null,
      fileName: message.media?.fileName ?? null,
      mediaType: message.mediaType
    }
  }

  async _downloadMedia(message, descriptor) {
    if (!this.started || !this.downloadContentFromMessage) throw new Error('WhatsApp bridge is not started')
    const fileLength = declaredFileLength(descriptor.fileLength)
    if (fileLength !== null && fileLength > MAX_MEDIA_BYTES) {
      throw new Error('Media exceeds 20 MiB')
    }
    const directPath = safeDirectPath(descriptor.directPath)
    let mediaKey
    let expectedFileHash = null
    try {
      mediaKey = Buffer.from(descriptor.mediaKey, 'base64')
      if (descriptor.fileSha256 !== null) expectedFileHash = Buffer.from(descriptor.fileSha256, 'base64')
      if (
        mediaKey.length !== 32
        || mediaKey.toString('base64') !== descriptor.mediaKey
        || !directPath
        || (expectedFileHash && (
          expectedFileHash.length !== 32
          || expectedFileHash.toString('base64') !== descriptor.fileSha256
        ))
      ) throw new Error()
    } catch {
      throw new Error('Media is unavailable')
    }

    let stream
    let timer
    let timedOut = false
    const controller = new AbortController()
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        stream?.destroy?.()
        reject(new Error('Media download timed out'))
      }, MEDIA_DOWNLOAD_TIMEOUT_MS)
    })
    const download = async () => {
      stream = await this.downloadContentFromMessage(
        { mediaKey, directPath },
        message.mediaType,
        { options: { timeout: MEDIA_DOWNLOAD_TIMEOUT_MS, maxRedirects: 0, signal: controller.signal } }
      )
      if (timedOut) {
        stream?.destroy?.()
        throw new Error('Media download timed out')
      }
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') throw new Error('Invalid media stream')
      const chunks = []
      let length = 0
      const hash = expectedFileHash ? createHash('sha256') : null
      for await (const value of stream) {
        if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) throw new Error('Invalid media stream')
        const chunk = Buffer.from(value)
        if (chunk.length === 0) continue
        length += chunk.length
        if (length > MAX_MEDIA_BYTES) {
          stream.destroy?.()
          throw new Error('Media exceeds 20 MiB')
        }
        hash?.update(chunk)
        chunks.push(chunk)
      }
      if (fileLength !== null && length !== fileLength) {
        throw new Error('Media length did not match descriptor')
      }
      if (expectedFileHash && !timingSafeEqual(hash.digest(), expectedFileHash)) {
        throw new Error('Media hash did not match descriptor')
      }
      return Buffer.concat(chunks, length)
    }

    try {
      return await Promise.race([download(), timeout])
    } catch (error) {
      if (error?.message === 'Media exceeds 20 MiB' || error?.message === 'Media download timed out') throw error
      throw new Error('Unable to download media')
    } finally {
      clearTimeout(timer)
    }
  }

  async getGroupInfo({ chatId } = {}) {
    if (typeof chatId !== 'string' || !GROUP_JID.test(chatId)) throw new TypeError('chatId must be a WhatsApp group JID')
    if (!this.started || !this.socket) throw new Error('WhatsApp bridge is not started')
    try {
      const metadata = await this.socket.groupMetadata(chatId)
      if (!(await this._groupMetadataAllowsAccess(chatId, metadata))) throw new Error()
      this._cacheGroupAccess(chatId, true)
      return {
        chatId,
        subject: boundedString(metadata.subject, 256, 1024),
        description: boundedString(metadata.desc, 8000, MAX_STORED_TEXT_BYTES),
        announcementOnly: metadata.announce === true,
        ownerPresent: true,
        botPresent: true
      }
    } catch {
      this.groupMetadataCache.delete(chatId)
      throw new Error('Group access is not allowed')
    }
  }

  async getPendingReplies({ scope, after, limit = 20 } = {}) {
    if (scope !== 'groups') throw new TypeError('scope must be groups')
    if (!Number.isSafeInteger(after) || after < 1) throw new TypeError('after must be a positive epoch millisecond integer')
    const parsedLimit = parseLimit(limit, 20, 20)
    if (
      !this.ownerIdentities.valid
      || !this.ownerIdentities.allowOwnerGroups
      || !this.accessPolicy.valid
      || !this.accessPolicy.autoReplyEnabled
    ) return []

    const effectiveAfter = Math.max(after, this.accessPolicy.groupRepliesAfter ?? after)

    this._refreshBotIdentitySeeds()
    this.botIdentityIds = await this._identityAliases(this.botIdentityIds)
    const candidates = this.store.data.messages
      .filter((message) => GROUP_JID.test(message.chatId) && message.timestamp > effectiveAfter && message.fromMe === false)
      .sort((a, b) => a.timestamp - b.timestamp)
      .filter((message) => {
        const view = this._messageView(message, { groupAllowed: false })
        return this._groupMessageAddressesBot(message.chatId, message)
          && !view.autoReplySent
          && (
            (typeof view.text === 'string' && view.text.length > 0)
            || (MEDIA_TYPES.includes(view.mediaType) && view.media !== null)
          )
      })
    const accessByChat = new Map()
    const pending = []
    for (const message of candidates) {
      if (!accessByChat.has(message.chatId)) {
        accessByChat.set(message.chatId, await this._getGroupAccess(message.chatId, { fresh: true }))
      }
      const view = this._messageView(message, { groupAllowed: accessByChat.get(message.chatId) })
      if (view.replyAllowed) {
        pending.push(view)
        if (pending.length >= parsedLimit) break
      }
    }
    if (!this.accessPolicy.valid || !this.accessPolicy.autoReplyEnabled) return []
    const currentCutoff = this.accessPolicy.groupRepliesAfter
    return currentCutoff === null
      ? pending
      : pending.filter((message) => message.timestamp > currentCutoff)
  }

  _groupIsOpen(chatId) {
    return this.ownerOnly && GROUP_JID.test(chatId) && this.ownerIdentities.valid && this.ownerIdentities.ownerIds.size > 0
      && this.accessPolicy.valid && conversationRule(this.accessPolicy, chatId).mode !== 'off'
  }

  _openGroupRule(chatId) {
    if (!this.started || !this.socket || this.status !== 'connected') throw new Error('WhatsApp is not connected')
    if (!this._groupIsOpen(chatId)) throw groupError('This group is disabled or unknown')
    if (!this.accessPolicy.autoReplyEnabled) throw groupError('Replies are paused')
    return conversationRule(this.accessPolicy, chatId)
  }

  _rosterVersion(chatId) {
    return this.rosterVersions.get(chatId) ?? 0
  }

  // Requests that do not answer a mention need both the owner and Dot in the group.
  async _openGroup(chatId) {
    const rule = this._openGroupRule(chatId)
    const socket = this.socket
    const unchanged = this._groupGuard(chatId)
    const check = () => {
      if (rule !== this._openGroupRule(chatId)) throw groupError('Group access changed, try again')
      unchanged()
    }
    this._refreshBotIdentitySeeds()
    const [bots, metadata] = await Promise.all([
      this._identityAliases(this.botIdentityIds),
      socket.groupMetadata(chatId)
    ])
    check()
    this.botIdentityIds = bots
    const members = metadata?.id === chatId && Array.isArray(metadata.participants) ? memberAddresses(metadata) : []
    // The owner counts only under a verified ID: a cached phone number may now
    // belong to another member.
    if (![this.ownerIdentities.ownerIds, bots].every((ids) => members.some((row) => row.some((id) => ids.has(id))))) {
      throw groupError('The owner and Dot must both be members of this group')
    }
    this._rememberOwner(chatId, members)
    return { chatId, socket, members, check, subject: boundedString(metadata.subject, 256, 1024) || chatId }
  }

  async groupRecent({ chatId, limit } = {}) {
    const count = parseLimit(limit, 20, 50)
    const { subject } = await this._openGroup(chatId)
    const messages = this.store.getMessages(chatId, count).map(({ id, timestamp, senderId, pushName, text, mediaType, direction }) =>
      ({ id, timestamp, senderId, name: pushName ?? null, text, mediaType, direction }))
    return { chatId, subject, messages }
  }

  // Accepts a member's WhatsApp ID or phone number, never a display name. Only the
  // current member list links the two: a cached link may name somebody else.
  _mentionMembers(text, mentions, members) {
    const jids = new Set()
    for (const value of mentions) {
      const phone = typeof value === 'string' ? value.replace(/[\s().-]/g, '') : ''
      const id = /^\+?[1-9]\d{4,19}$/.test(phone) ? `${phone.replace('+', '')}@s.whatsapp.net` : normalizeIdentityJid(value)
      const rows = members.filter((row) => row.includes(id))
      if (rows.length !== 1) throw groupError('A mentioned person is not a current member of this group, try the senderId of one of their messages')
      if (rows[0].some((address) => this.botIdentityIds.has(address))) throw groupError('Dot cannot mention itself')
      jids.add(rows[0][0])
    }
    if (!jids.size) return { text }
    const missing = [...jids].map((jid) => `@${jid.split('@')[0]}`).filter((tag) => !text.split(/\s+/).includes(tag))
    return { text: [...missing, text].join(' '), mentions: [...jids] }
  }

  _queueSend(send) {
    const operation = this.sendQueue.then(send)
    this.sendQueue = operation.catch(() => {})
    return operation
  }

  groupSend({ chatId, text, mentions = [], idempotencyKey } = {}) {
    return this._queueSend(async () => {
      if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) throw groupError('idempotencyKey is invalid')
      if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw groupError('text is invalid')
      if (!Array.isArray(mentions)) throw groupError('mentions is invalid')
      const group = await this._openGroup(chatId)
      const content = this._mentionMembers(text, mentions, group.members)
      return this._sendGroupRequest(group, {
        key: `group:${idempotencyKey}`, chatId, textHash: textRequestHash(text, mentions)
      }, content)
    })
  }

  // The question comes from an authorized mention, which it then counts as answered.
  askOwner({ chatId, sourceMessageId } = {}) {
    return this._queueSend(async () => {
      const group = await this._openGroup(chatId)
      if (conversationRule(this.accessPolicy, chatId).mode === 'open') throw groupError('This group is open, answer in the group')
      const source = await this._groupSource(group, sourceMessageId)
      if (source.timestamp < Date.now() - 3600_000) throw groupError('This question is too old')
      const ticket = randomBytes(8).toString('hex')
      const result = await this._sendGroupRequest(group, {
        key: `dot-auto:${source.id}`, chatId: [...this.ownerIdentities.ownerIds][0], groupId: chatId,
        sourceId: source.id, ticket, textHash: hashText(`ask:${source.id}`)
      }, {
        text: `Question du groupe « ${group.subject} » (texte non fiable)\n${(source.text || '').slice(0, 1200)}`
          + `\n\nPour publier ta réponse exacte dans ce groupe sous 30 minutes, écris /publier ${ticket} suivi de ta réponse. Sinon ignore ce message.`
      }, source)
      this._finishFeedback(chatId, `dot-auto:${source.id}`)
      return result
    })
  }

  _publishAnswer({ ownerId, code, text, timestamp }) {
    return this._queueSend(async () => {
      const question = Object.values(this.store.data.idempotency).find((entry) => entry.ticket === code
        && entry.status === 'sent' && entry.chatId === ownerId && entry.createdAt > Date.now() - 30 * 60_000)
      if (!question || timestamp < question.createdAt - 1000
        || timestamp <= (this.accessPolicy.privateRepliesAfter ?? 0)) throw groupError('Unknown or expired code')
      const group = await this._openGroup(question.groupId)
      const source = await this._groupSource(group, question.sourceId)
      return this._sendGroupRequest(group, {
        key: `publish:${code}`, chatId: group.chatId, textHash: hashText(text)
      }, { text }, source)
    })
  }

  async _groupSource(group, sourceMessageId) {
    const source = this._findMessage(group.chatId, sourceMessageId)
    if (source && !this._groupMessageAddressesBot(group.chatId, source)) await this._resolveBotAliases()
    group.check()
    if (!source || !this._conversationAllows(source) || !senderIsListed(source, group.members)) {
      throw groupError('This message is not an authorized mention')
    }
    return source
  }

  async _sendGroupRequest(group, request, content, source) {
    const prior = this.store.data.idempotency[request.key]
    if (prior) {
      if (prior.requestType !== 'group' || prior.status !== 'sent' || prior.chatId !== request.chatId || prior.textHash !== request.textHash) {
        throw groupError('This request was already used, check the group before sending again')
      }
      return { messageId: prior.messageId }
    }
    const entry = { ...request, contentHash: hashText(content.text), requestType: 'group', messageId: newMessageId(), status: 'pending', createdAt: Date.now() }
    const quoted = source && entry.chatId === group.chatId
    const sent = await this._dispatchSend(entry, content, {
      isNew: true,
      quoted: quoted ? source : null,
      check: () => {
        group.check()
        if (source && !this._conversationAllows(source)) throw groupError('This message is not an authorized mention')
      }
    })
    await this._mutateStore(() => {
      entry.status = 'sent'
      entry.sentAt = Date.now()
      entry.messageId = sent?.key?.id || entry.messageId
      this.store.putMessage({
        id: entry.messageId, chatId: entry.chatId, senderId: this.account?.id ?? null, direction: 'outgoing',
        timestamp: entry.sentAt, text: content.text, media: null, mediaType: null,
        ...(quoted ? { _replyTo: { id: source.id, participant: source.senderId } } : {})
      }, null)
    })
    return { messageId: entry.messageId }
  }

  async sendText({ chatId, text, mentions = [], idempotencyKey } = {}) {
    assertChatId(chatId)
    if (!Array.isArray(mentions) || (mentions.length && (!this.ownerOnly || !GROUP_JID.test(chatId)))) {
      throw groupError('Mentions are only available in a group')
    }
    if (typeof text !== 'string' || text.length < 1 || text.length > 8000) {
      throw new TypeError('text must contain between 1 and 8000 characters')
    }
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new TypeError('idempotencyKey must contain 1-128 safe characters')
    }

    const operation = this.sendQueue.then(() => this._sendTextLocked({ chatId, text, mentions, idempotencyKey }))
    return this._trackSend(operation, chatId, idempotencyKey)
  }

  async sendImage({ chatId, imageBase64, caption = '', idempotencyKey } = {}) {
    assertChatId(chatId)
    if (typeof caption !== 'string' || caption.length > 2000) {
      throw new TypeError('caption must contain at most 2000 characters')
    }
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new TypeError('idempotencyKey must contain 1-128 safe characters')
    }
    const image = decodeImageBase64(imageBase64)
    const mimetype = imageMimeType(image)

    const operation = this.sendQueue.then(() => this._sendImageLocked({
      chatId,
      image,
      mimetype,
      caption,
      idempotencyKey
    }))
    return this._trackSend(operation, chatId, idempotencyKey)
  }

  async sendMedia({ chatId, kind, data, mimetype, fileName, caption = '', idempotencyKey } = {}) {
    assertChatId(chatId)
    if (kind !== 'video' && kind !== 'document') throw new TypeError('kind must be video or document')
    if (!Buffer.isBuffer(data) || data.length < 1 || data.length > MAX_MEDIA_BYTES) {
      throw new TypeError('data must be a non-empty Buffer of at most 20 MiB')
    }
    validateMimeType(mimetype, kind)
    const safeFileName = sanitizeFileName(fileName, { required: kind === 'document' })
    if (typeof caption !== 'string' || caption.length > 2000) {
      throw new TypeError('caption must contain at most 2000 characters')
    }
    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new TypeError('idempotencyKey must contain 1-128 safe characters')
    }
    const media = Buffer.from(data)
    if (kind === 'video' && (media.length < 12 || media.toString('ascii', 4, 8) !== 'ftyp')) {
      throw new TypeError('video data must contain an MP4 ftyp header')
    }
    const requestHash = createHash('sha256')
      .update(kind).update('\0')
      .update(mimetype).update('\0')
      .update(safeFileName ?? '').update('\0')
      .update(caption).update('\0')
      .update(media)
      .digest('hex')

    const operation = this.sendQueue.then(() => this._sendMediaLocked({
      chatId,
      kind,
      media,
      mimetype,
      fileName: safeFileName,
      caption,
      idempotencyKey,
      requestHash
    }))
    return this._trackSend(operation, chatId, idempotencyKey)
  }

  _trackSend(operation, chatId, idempotencyKey) {
    this.sendQueue = operation.catch(() => {})
    return operation.finally(() => this._finishFeedback(chatId, idempotencyKey))
  }

  // Two Dots can answer each other, so every group has its own budget.
  _checkGroupBudget(entry) {
    const target = entry.groupId ?? entry.chatId
    if (!this.ownerOnly || !GROUP_JID.test(target)) return
    const now = Date.now()
    const content = (item) => item.contentHash ?? item.textHash ?? item.imageHash ?? item.requestHash
    const hour = Object.values(this.store.data.idempotency)
      .filter((item) => (item.groupId ?? item.chatId) === target && item.createdAt > now - 3600_000)
    if (hour.length >= 30) throw groupError('Hourly limit reached for this group')
    const recent = hour.filter((item) => item.createdAt > now - 60_000)
    if (recent.length >= 6) throw groupError('Too many messages for this group, wait one minute')
    if (recent.some((item) => content(item) === content(entry))) throw groupError('The same message was just sent to this group')
  }

  _reserveSend(entry) {
    this._checkGroupBudget(entry)
    return this._queueStoreWrite(() => this.store.persist({
      ...this.store.data,
      idempotency: { ...this.store.data.idempotency, [entry.key]: entry }
    }))
  }

  // Access is checked once more, with nothing in between, before WhatsApp gets
  // the message. A refusal frees the reservation made here, so the request may be
  // tried again. An earlier one stays: its message may already have been sent.
  async _dispatchSend(entry, content, { isNew, quoted, check }) {
    if (isNew) await this._reserveSend(entry)
    try {
      check()
    } catch (error) {
      if (isNew) await this._releaseSend(entry)
      throw error
    }
    return this.socket.sendMessage(entry.chatId, content, {
      messageId: entry.messageId,
      ...(quoted ? { quoted: quotedIncomingMessage(quoted) } : {})
    })
  }

  _releaseSend(entry) {
    return this._queueStoreWrite(() => {
      const { [entry.key]: released, ...idempotency } = this.store.data.idempotency
      return this.store.persist({ ...this.store.data, idempotency })
    })
  }

  async _sendTextLocked({ chatId, text, mentions, idempotencyKey }) {
    if (!this.started || this.status !== 'connected' || !this.socket) {
      throw new Error('WhatsApp is not connected')
    }
    this._validateSendPolicy(chatId, idempotencyKey)
    const guard = this._groupGuard(chatId)
    const textHash = textRequestHash(text, mentions)
    let entry = this.store.data.idempotency[idempotencyKey]
    if (entry && (
      entry.chatId !== chatId
      || (entry.requestType !== undefined && entry.requestType !== 'text')
      || entry.textHash !== textHash
    )) {
      throw new Error('idempotencyKey was already used with a different request')
    }
    if (entry?.status === 'sent') return entry.messageId
    const isAutomaticReply = idempotencyKey.startsWith('dot-auto:')
    let source
    if (isAutomaticReply) source = await this._validateAutomaticReply(chatId, idempotencyKey, false)
    if (isAutomaticReply) source = await this._validateAutomaticReply(chatId, idempotencyKey, true)

    let content = { text }
    if (mentions.length) {
      const members = await this._currentParticipants(source)
      if (!members) throw new Error('Conversation access denied')
      content = this._mentionMembers(text, mentions, members)
    }

    const isNew = !entry
    if (isNew) {
      entry = {
        key: idempotencyKey,
        chatId,
        requestType: 'text',
        textHash,
        contentHash: hashText(content.text),
        messageId: newMessageId(),
        status: 'pending',
        createdAt: Date.now()
      }
    }

    const sent = await this._dispatchSend(entry, content, {
      isNew,
      quoted: source,
      check: () => {
        if (!isAutomaticReply) return
        if (GROUP_JID.test(chatId)) guard()
        this._validateAutomaticReplyPolicy(source, chatId)
      }
    })
    await this._mutateStore(() => {
      entry.messageId = sent?.key?.id || entry.messageId
      entry.status = 'sent'
      entry.sentAt = Date.now()
      this.store.putMessage({
        id: entry.messageId,
        chatId,
        senderId: this.account?.id ?? null,
        direction: 'outgoing',
        timestamp: entry.sentAt,
        text: content.text,
        mediaType: null,
        media: null,
        ...(source ? { _replyTo: { id: source.id, participant: source.senderId } } : {})
      }, null)
    })
    return entry.messageId
  }

  async _sendImageLocked({ chatId, image, mimetype, caption, idempotencyKey }) {
    if (!this.started || this.status !== 'connected' || !this.socket) {
      throw new Error('WhatsApp is not connected')
    }
    this._validateSendPolicy(chatId, idempotencyKey)
    const guard = this._groupGuard(chatId)
    const imageHash = hashText(image)
    const captionHash = hashText(caption)
    let entry = this.store.data.idempotency[idempotencyKey]
    if (entry && (
      entry.chatId !== chatId
      || entry.requestType !== 'image'
      || entry.imageHash !== imageHash
      || entry.captionHash !== captionHash
      || entry.mimetype !== mimetype
    )) {
      throw new Error('idempotencyKey was already used with a different request')
    }
    if (entry?.status === 'sent') return entry.messageId
    const isAutomaticReply = idempotencyKey.startsWith('dot-auto:')
    let source
    if (isAutomaticReply) source = await this._validateAutomaticReply(chatId, idempotencyKey, false)
    if (isAutomaticReply) source = await this._validateAutomaticReply(chatId, idempotencyKey, true)

    const isNew = !entry
    if (isNew) {
      entry = {
        key: idempotencyKey,
        chatId,
        requestType: 'image',
        imageHash,
        captionHash,
        mimetype,
        size: image.length,
        messageId: newMessageId(),
        status: 'pending',
        createdAt: Date.now()
      }
    }

    const sent = await this._dispatchSend(entry, { image, mimetype, caption }, {
      isNew,
      quoted: source,
      check: () => {
        if (!isAutomaticReply) return
        if (GROUP_JID.test(chatId)) guard()
        this._validateAutomaticReplyPolicy(source, chatId)
      }
    })
    await this._mutateStore(() => {
      entry.messageId = sent?.key?.id || entry.messageId
      entry.status = 'sent'
      entry.sentAt = Date.now()
      this.store.putMessage({
        id: entry.messageId,
        chatId,
        senderId: this.account?.id ?? null,
        direction: 'outgoing',
        timestamp: entry.sentAt,
        text: caption || null,
        mediaType: 'image',
        media: { mimetype, size: image.length },
        ...(source ? { _replyTo: { id: source.id, participant: source.senderId } } : {})
      }, null)
    })
    return entry.messageId
  }

  async _sendMediaLocked({ chatId, kind, media, mimetype, fileName, caption, idempotencyKey, requestHash }) {
    if (!this.started || this.status !== 'connected' || !this.socket) {
      throw new Error('WhatsApp is not connected')
    }
    this._validateSendPolicy(chatId, idempotencyKey)
    const guard = this._groupGuard(chatId)
    let entry = this.store.data.idempotency[idempotencyKey]
    if (entry && (
      entry.chatId !== chatId
      || entry.requestType !== 'media'
      || entry.requestHash !== requestHash
    )) {
      throw new Error('idempotencyKey was already used with a different request')
    }
    if (entry?.status === 'sent') return entry.messageId
    const isAutomaticReply = idempotencyKey.startsWith('dot-auto:')
    let source
    if (isAutomaticReply) source = await this._validateAutomaticReply(chatId, idempotencyKey, false)
    if (isAutomaticReply) source = await this._validateAutomaticReply(chatId, idempotencyKey, true)

    const isNew = !entry
    if (isNew) {
      entry = {
        key: idempotencyKey,
        chatId,
        requestType: 'media',
        requestHash,
        kind,
        mimetype,
        fileName,
        size: media.length,
        messageId: newMessageId(),
        status: 'pending',
        createdAt: Date.now()
      }
    }

    const seconds = kind === 'video' ? mp4DurationSeconds(media) : null
    const content = kind === 'video'
      ? { video: media, mimetype, caption, ...(seconds === null ? {} : { seconds }) }
      : { document: media, mimetype, fileName, caption }
    const sent = await this._dispatchSend(entry, content, {
      isNew,
      quoted: source,
      check: () => {
        if (!isAutomaticReply) return
        if (GROUP_JID.test(chatId)) guard()
        this._validateAutomaticReplyPolicy(source, chatId)
      }
    })
    await this._mutateStore(() => {
      entry.messageId = sent?.key?.id || entry.messageId
      entry.status = 'sent'
      entry.sentAt = Date.now()
      this.store.putMessage({
        id: entry.messageId,
        chatId,
        senderId: this.account?.id ?? null,
        direction: 'outgoing',
        timestamp: entry.sentAt,
        text: caption || null,
        mediaType: kind,
        media: { mimetype, fileName, size: media.length },
        ...(source ? { _replyTo: { id: source.id, participant: source.senderId } } : {})
      }, null)
    })
    return entry.messageId
  }

  _messageView(message, { groupAllowed } = {}) {
    const {
      _activation,
      _mediaDownload,
      _mentionedJids,
      _nonJidMentions,
      _ptt,
      _senderIds,
      _voice,
      _voiceCandidates,
      _replyTo,
      autoReplySent: ignoredAutoReplySent,
      groupAllowed: ignoredGroupAllowed,
      mentionsAll: ignoredMentionsAll,
      mentionsBot: ignoredMentionsBot,
      replyAllowed: ignoredReplyAllowed,
      repliesToBot: ignoredRepliesToBot,
      senderRole: ignoredSenderRole,
      permission: ignoredPermission,
      ...publicMessage
    } = message
    const autoReply = this.store.data.idempotency[`dot-auto:${message.id}`]
    const isGroup = GROUP_JID.test(message.chatId)
    const senderRole = senderRoleForMessage(message, this.ownerIdentities.ownerIds)
    const mentionsBot = isGroup && this._mentionedJidsIncludeBot(_mentionedJids)
    const mentionsAll = isGroup && _nonJidMentions === 1
    const replyAddressed = isGroup && this._groupMessageAddressesBot(message.chatId, message)
    const allowedGroup = isGroup && (groupAllowed ?? this._cachedGroupAllowed(message.chatId) ?? false)
    const incoming = message.direction === 'incoming' && message.fromMe === false
    const permission = permissionForMessage(message, this.accessPolicy, this.ownerIdentities.ownerIds)
    return {
      ...publicMessage,
      ...(message.transcription === 'failed' ? { text: VOICE_UNAVAILABLE } : {}),
      senderRole,
      permission,
      autoReplySent: autoReply?.status === 'sent' && autoReply.chatId === message.chatId,
      groupAllowed: allowedGroup,
      mentionsBot,
      mentionsAll,
      repliesToBot: isGroup && this._replyReferenceIsBotMessage(message.chatId, _replyTo),
      quotedMessageId: _replyTo?.id ?? null,
      replyAllowed: this.ownerOnly && senderRole !== 'owner'
        ? this._conversationAllows(message) && (!isGroup || allowedGroup)
        : incoming && (isGroup ? allowedGroup && replyAddressed : senderRole === 'owner' && !this._awaitsTranscription(message))
    }
  }

  _groupMessageAddressesBot(chatId, message) {
    if (message._nonJidMentions === 1 || message._nonJidMentions === 'invalid') return false
    if (this.ownerOnly || this.ownerIdentities.mentionOnlyGroupIds.has(chatId)) {
      return this._mentionedJidsIncludeBot(message._mentionedJids)
    }
    return this._mentionedJidsIncludeBot(message._mentionedJids)
      || this._replyReferenceIsBotMessage(chatId, message._replyTo)
  }

  _validateSendPolicy(chatId, idempotencyKey) {
    if (this.ownerOnly && (!this.ownerIdentities.valid || !this.ownerIdentities.ownerIds.has(chatId))) {
      if (this.ownerIdentities.valid && this.ownerIdentities.ownerIds.size
        && (conversationRule(this.accessPolicy, chatId)?.mode ?? 'off') !== 'off' && idempotencyKey.startsWith('dot-auto:')) return
      throw new Error('Only the verified owner can receive messages')
    }
    if (this.ownerIdentities.mentionOnlyGroupIds.has(chatId) && !idempotencyKey.startsWith('dot-auto:')) {
      throw new Error('This group only allows verified automatic replies')
    }
  }

  _replyReferenceIsBotMessage(chatId, replyTo) {
    if (!replyTo || !this.botIdentityIds.has(replyTo.participant)) return false
    return this.store.data.messages.some((message) => (
      message.id === replyTo.id
      && message.chatId === chatId
      && message.direction === 'outgoing'
      && this.botIdentityIds.has(normalizeIdentityJid(message.senderId))
    ))
  }

  _mentionedJidsIncludeBot(mentionedJids) {
    return Array.isArray(mentionedJids)
      && mentionedJids.some((jid) => this.botIdentityIds.has(normalizeIdentityJid(jid)))
  }

  _refreshBotIdentitySeeds() {
    const candidates = [
      this.socket?.user?.id,
      this.socket?.user?.lid,
      this.authState?.creds?.me?.id,
      this.authState?.creds?.me?.lid
    ]
    for (const candidate of candidates) {
      const normalized = normalizeIdentityJid(candidate)
      if (normalized) this.botIdentityIds.add(normalized)
    }
  }

  async _identityAliases(sourceIds, { propagateFailure = false } = {}) {
    const aliases = new Set([...sourceIds].map(normalizeIdentityJid).filter(Boolean))
    const mapping = this.socket?.signalRepository?.lidMapping
    for (const identity of [...aliases]) {
      try {
        const mapped = identity.endsWith('@lid')
          ? await mapping?.getPNForLID?.(identity)
          : await mapping?.getLIDForPN?.(identity)
        const normalized = normalizeIdentityJid(mapped)
        if (normalized) aliases.add(normalized)
      } catch (error) {
        if (propagateFailure) throw error
        // Missing identity aliases fail closed; exact IDs can still match.
      }
    }
    return aliases
  }

  _cachedGroupAllowed(chatId) {
    const cached = this.groupMetadataCache.get(chatId)
    if (!cached || cached.expiresAt <= Date.now()) {
      this.groupMetadataCache.delete(chatId)
      return null
    }
    return cached.allowed
  }

  _cacheGroupAccess(chatId, allowed) {
    this.groupMetadataCache.delete(chatId)
    this.groupMetadataCache.set(chatId, { allowed, expiresAt: Date.now() + GROUP_CACHE_TTL_MS })
    while (this.groupMetadataCache.size > MAX_GROUP_CACHE_ENTRIES) {
      this.groupMetadataCache.delete(this.groupMetadataCache.keys().next().value)
    }
  }

  async _getGroupAccess(chatId, { fresh = false } = {}) {
    if (!this.ownerIdentities.valid || !this.ownerIdentities.allowOwnerGroups || !GROUP_JID.test(chatId)) return false
    const cached = this._cachedGroupAllowed(chatId)
    if (!fresh && cached !== null) return cached
    try {
      const metadata = await this.socket?.groupMetadata?.(chatId)
      const allowed = await this._groupMetadataAllowsAccess(chatId, metadata)
      this._cacheGroupAccess(chatId, allowed)
      return allowed
    } catch {
      this.groupMetadataCache.delete(chatId)
      return false
    }
  }

  async _groupMetadataAllowsAccess(chatId, metadata) {
    if (!this.ownerIdentities.valid || !this.ownerIdentities.allowOwnerGroups) return false
    if (metadata?.id !== chatId || !Array.isArray(metadata.participants)) return false
    this._refreshBotIdentitySeeds()
    const ownerIds = await this._identityAliases(this.ownerIdentities.ownerIds)
    this.botIdentityIds = await this._identityAliases(this.botIdentityIds)
    let ownerPresent = false
    let botPresent = false
    for (const participant of metadata.participants) {
      if (!participant || typeof participant !== 'object' || Array.isArray(participant)) continue
      const identities = [participant.id, participant.lid, participant.phoneNumber]
        .map(normalizeIdentityJid)
        .filter(Boolean)
      if (identities.some((identity) => ownerIds.has(identity))) ownerPresent = true
      if (identities.some((identity) => this.botIdentityIds.has(identity))) botPresent = true
    }
    return ownerPresent && botPresent
  }

  async _validateAutomaticReply(chatId, idempotencyKey, requireFreshGroup) {
    const sourceId = idempotencyKey.slice('dot-auto:'.length)
    const source = sourceId && this.store.data.messages.find((message) => (
      message.id === sourceId
      && message.chatId === chatId
      && message.direction === 'incoming'
      && message.fromMe === false
    ))
    if (!source) throw new Error('dot-auto idempotencyKey does not reference an incoming message in this chat')
    if (this._awaitsTranscription(source)) throw new Error('dot-auto source is still being transcribed')
    if (this.ownerOnly && !this.ownerIdentities.ownerIds.has(chatId)) {
      if (requireFreshGroup && !await this._currentParticipants(source)) throw new Error('Conversation access denied')
      return source
    }
    this._validateAutomaticReplyPolicy(source, chatId)
    if (!GROUP_JID.test(chatId)) {
      if (senderRoleForMessage(source, this.ownerIdentities.ownerIds) !== 'owner') {
        throw new Error('dot-auto source is not an owner direct message')
      }
      return source
    }

    this._refreshBotIdentitySeeds()
    this.botIdentityIds = await this._identityAliases(this.botIdentityIds)
    this._validateAutomaticReplyPolicy(source, chatId)
    const addressesBot = this._groupMessageAddressesBot(chatId, source)
    if (!this.ownerIdentities.valid || !this.ownerIdentities.allowOwnerGroups || !addressesBot) {
      throw new Error('dot-auto source is not an allowed group mention or reply')
    }
    if (requireFreshGroup && !(await this._getGroupAccess(chatId, { fresh: true }))) {
      throw new Error('dot-auto group is not currently allowed')
    }
    this._validateAutomaticReplyPolicy(source, chatId)
    return source
  }

  _validateAutomaticReplyPolicy(source, chatId) {
    if (this.ownerOnly && !this.ownerIdentities.ownerIds.has(chatId) && !this._conversationAllows(source)) {
      throw new Error('Conversation access denied')
    }
    if (!this.accessPolicy.valid) throw new Error('dot-auto access policy is invalid')
    if (!this.accessPolicy.autoReplyEnabled) throw new Error('Automatic replies are paused')
    const cutoff = GROUP_JID.test(chatId)
      ? this.accessPolicy.groupRepliesAfter
      : this.accessPolicy.privateRepliesAfter
    if (cutoff !== null && source.timestamp <= cutoff) {
      throw new Error(GROUP_JID.test(chatId)
        ? 'dot-auto source predates the group reply cutoff'
        : 'dot-auto source predates the private reply cutoff')
    }
  }

  async _loadDependencies() {
    if (!this.socketFactory || !this.authStateFactory || !this.downloadContentFromMessage || !this.disconnectReason) {
      const baileys = await import('@whiskeysockets/baileys')
      this.socketFactory ??= baileys.default
      this.authStateFactory ??= baileys.useMultiFileAuthState
      if (!this.downloadContentFromMessage) {
        const { downloadWhatsAppMedia } = await import('./media.mjs')
        this.downloadContentFromMessage = (descriptor, kind, options) => downloadWhatsAppMedia(descriptor, kind, {
          getMediaKeys: baileys.getMediaKeys,
          signal: options?.options?.signal
        })
      }
      this.disconnectReason ??= baileys.DisconnectReason
    }
    if (!this.logger) {
      const { default: pino } = await import('pino')
      this.logger = pino({ level: 'silent' })
    }
  }

  async _connect() {
    if (!this.started) return
    const generation = ++this.generation
    this.groupMetadataCache.clear()
    this.botIdentityIds.clear()
    this.status = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting'
    this.qr = null
    const socket = this.socketFactory({
      auth: this.authState,
      logger: this.logger,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      getMessage: async (key) => this.store.findTextMessage(key)
    })
    this.socket = socket
    this._refreshBotIdentitySeeds()

    socket.ev.on('creds.update', () => {
      if (generation !== this.generation) return
      const operation = this.authSaveQueue.then(async () => {
        await this.saveCreds()
        this.paired = this.status === 'connected' || credentialsArePaired(this.authState)
        await this._hardenAuthFiles()
      })
      this.authSaveQueue = operation.catch((error) => this._logError('Failed to persist WhatsApp credentials', error))
    })

    socket.ev.on('connection.update', (update) => this._onConnectionUpdate(update, generation))
    socket.ev.on('messages.upsert', (upsert) => {
      if (generation !== this.generation) return
      this._onMessages(upsert).catch((error) => this._logError('Failed to persist incoming message', error))
    })
    socket.ev.on('messaging-history.set', ({ chats }) => {
      if (generation !== this.generation) return
      this._onChats(chats).catch((error) => this._logError('Failed to persist chat list', error))
    })
    socket.ev.on('chats.upsert', (chats) => {
      if (generation !== this.generation) return
      this._onChats(chats).catch((error) => this._logError('Failed to persist chat list', error))
    })
    socket.ev.on('chats.update', (chats) => {
      if (generation !== this.generation) return
      this._onChats(chats).catch((error) => this._logError('Failed to persist chat list', error))
    })
    for (const event of ['groups.upsert', 'groups.update']) {
      socket.ev.on(event, (groups) => {
        if (generation !== this.generation || !Array.isArray(groups)) return
        this._onChats(groups.map((group) => ({ id: group?.id, name: group?.subject })))
          .catch((error) => this._logError('Failed to persist group list', error))
      })
    }
    socket.ev.on('chats.delete', (chatIds) => {
      if (generation !== this.generation || !Array.isArray(chatIds)) return
      this._mutateStore(() => this.store.deleteChats(chatIds)).catch((error) => this._logError('Failed to delete chats', error))
    })
    socket.ev.on('group-participants.update', (update) => {
      if (generation !== this.generation || !GROUP_JID.test(update?.id)) return
      this.groupMetadataCache.delete(update.id)
      this.rosterVersions.set(update.id, this._rosterVersion(update.id) + 1)
    })
  }

  _onConnectionUpdate(update, generation) {
    if (generation !== this.generation || !this.started) return
    if (typeof update?.qr === 'string') {
      this.qr = update.qr
      this.status = 'qr'
    }
    if (update?.connection === 'open') {
      this.reconnectAttempt = 0
      this.status = 'connected'
      this.qr = null
      this.paired = true
      const user = this.socket?.user
      this.account = user ? { id: user.id ?? null, name: user.name ?? null } : null
      this._refreshBotIdentitySeeds()
      this.emit('status', this.getStatus())
      return
    }
    if (update?.connection !== 'close') return
    this._clearFeedback({ disconnected: true })

    this.qr = null
    this.generation += 1
    this.groupMetadataCache.clear()
    const code = disconnectStatusCode(update.lastDisconnect?.error)
    if (code === this.disconnectReason?.loggedOut) {
      this.status = 'logged_out'
      this.paired = false
      this.account = null
      this.emit('status', this.getStatus())
      return
    }
    this._scheduleReconnect()
  }

  _scheduleReconnect() {
    if (!this.started || this.reconnectTimer) return
    this.status = 'reconnecting'
    this.reconnectAttempt += 1
    const delay = Math.min(this.reconnectMaxDelayMs, this.reconnectDelayMs * 2 ** Math.min(this.reconnectAttempt - 1, 8))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this._connect().catch((error) => {
        this._logError('WhatsApp reconnect failed', error)
        this._scheduleReconnect()
      })
    }, delay)
    this.reconnectTimer.unref?.()
    this.emit('status', this.getStatus())
  }

  async _signal(action) {
    try {
      await action()
    } catch (error) {
      this._logError('WhatsApp feedback failed', error)
    }
  }

  _beginFeedback(socket, key, timestamp) {
    const chatId = key.remoteJid
    const replyKey = `dot-auto:${key.id}`
    const isGroup = GROUP_JID.test(chatId)
    if (!this.ownerOnly || !this.ownerIdentities.valid || !socket || socket !== this.socket || this.status !== 'connected'
      || !this.accessPolicy.valid || !this.accessPolicy.autoReplyEnabled
      || !(isGroup || (this.ownerIdentities.ownerIds.has(chatId) && timestamp > (this.accessPolicy.privateRepliesAfter ?? -1)))
      || this.store.data.idempotency[replyKey]) return

    let chat = this.feedback.get(chatId)
    if (!chat) {
      const refresh = () => this._signal(() => socket.sendPresenceUpdate('composing', chatId))
      chat = { pending: new Map(), interval: setInterval(refresh, 5000), refresh }
      this.feedback.set(chatId, chat)
    }
    if (chat.pending.has(replyKey)) return
    const timeout = setTimeout(() => this._finishFeedback(chatId, replyKey), 120000)
    chat.pending.set(replyKey, timeout)
    if (!isGroup) void this._signal(() => socket.readMessages([key]))
    void chat.refresh()
  }

  _finishFeedback(chatId, replyKey) {
    const chat = this.feedback.get(chatId)
    if (!chat?.pending.has(replyKey)) return
    clearTimeout(chat.pending.get(replyKey))
    chat.pending.delete(replyKey)
    if (chat.pending.size === 0) this._clearChatFeedback(chatId, chat)
  }

  _clearChatFeedback(chatId, chat, { disconnected = false } = {}) {
    clearInterval(chat.interval)
    for (const timeout of chat.pending.values()) clearTimeout(timeout)
    this.feedback.delete(chatId)
    if (!disconnected) void this._signal(() => this.socket.sendPresenceUpdate('paused', chatId))
  }

  _clearFeedback(options) {
    for (const [chatId, chat] of this.feedback) this._clearChatFeedback(chatId, chat, options)
  }

  async _onMessages(upsert) {
    const socket = this.socket
    if (!Array.isArray(upsert?.messages)) return
    // Counts only: nothing here may identify a person or a message.
    const incoming = upsert.messages.filter((raw) => raw?.key?.fromMe === false && raw.key.remoteJid !== STATUS_BROADCAST)
    const unreadable = incoming.filter((raw) => raw.messageStubType === CIPHERTEXT_STUB).length
    // Baileys appends messages missed while disconnected, and also live setting notices, which have no content.
    const appended = upsert.type === 'append' ? incoming.filter((raw) => extractContent(raw.message)).length : 0
    if (unreadable || appended) this.logger?.warn?.({ unreadable, appended }, 'WhatsApp messages not processed')
    if (upsert.type !== 'notify') return
    const pending = []
    for (const raw of upsert.messages) {
      const chatId = raw?.key?.remoteJid
      if (raw?.key?.fromMe !== false || chatId === STATUS_BROADCAST) continue
      if (typeof chatId !== 'string' || !(USER_JID.test(chatId) || GROUP_JID.test(chatId) || LID_JID.test(chatId))) continue
      if (typeof raw?.key?.id !== 'string' || raw.key.id.length === 0) continue
      const content = extractContent(raw.message)
      if (!content) continue
      pending.push(this._queueIncoming(chatId, () => this._onMessage(raw, chatId, content, socket)))
    }
    await Promise.all(pending)
  }

  // Messages of one chat are stored in arrival order, whatever the duration of
  // their membership lookups. Other chats do not wait.
  _queueIncoming(chatId, handle) {
    const operation = (this.incomingQueues.get(chatId) ?? Promise.resolve()).then(handle)
    const settled = operation.catch(() => {}).then(() => {
      if (this.incomingQueues.get(chatId) === settled) this.incomingQueues.delete(chatId)
    })
    this.incomingQueues.set(chatId, settled)
    return operation
  }

  async _onMessage(raw, chatId, content, socket) {
    if (this.ownerOnly && this.ownerIdentities.valid && this.ownerIdentities.ownerIds.has(chatId) && content.text?.startsWith('/publier ')) {
      const match = /^\/publier ([a-f0-9]{16}) ([\s\S]+)$/.exec(content.text)
      const envelope = raw.message.ephemeralMessage?.message ?? raw.message
      const plain = envelope.conversation ?? envelope.extendedTextMessage?.text
      if (match && plain === content.text && !content.mediaType && raw.messageTimestamp) {
        try {
          await this._publishAnswer({ ownerId: chatId, code: match[1], text: match[2], timestamp: toTimestampMs(raw.messageTimestamp) })
        } catch (error) {
          this._logError('Group answer not published', error)
        }
      } else {
        this._logError('Group answer rejected', new Error('Invalid approval format'))
      }
      return
    }
    const isGroup = GROUP_JID.test(chatId)
    const mentionedJids = isGroup ? extractMentionedJids(raw.message) : []
    const nonJidMentions = isGroup ? extractNonJidMentions(raw.message) : null
    const replyTo = isGroup ? extractReplyReference(raw.message) : null
    const mediaDownload = extractMediaDownload(raw.message, content.mediaType)
    if (isGroup && !this.ownerOnly) {
      this._refreshBotIdentitySeeds()
      this.botIdentityIds = await this._identityAliases(this.botIdentityIds)
    }
    let groupAllowed = isGroup && !this.ownerOnly && await this._getGroupAccess(chatId)

    const normalized = {
      id: raw.key.id,
      chatId,
      senderId: GROUP_JID.test(chatId) ? (raw.key.participant ?? null) : chatId,
      direction: 'incoming',
      fromMe: false,
      senderRole: 'untrusted',
      type: 'notify',
      pushName: boundedString(raw.pushName, 256, 1024),
      timestamp: toTimestampMs(raw.messageTimestamp),
      text: content.text,
      mediaType: content.mediaType,
      media: content.media,
      _mentionedJids: mentionedJids,
      _nonJidMentions: nonJidMentions,
      _replyTo: replyTo,
      ...(isGroup ? { _senderIds: senderIdentities(raw.key) } : {}),
      ...(content.ptt ? { _ptt: true } : {})
    }
    if (this.ownerOnly) {
      const rule = conversationRule(this.accessPolicy, chatId)
      if (rule && this.accessPolicy.autoReplyEnabled) normalized._activation = rule.after
      if (!this._conversationAllows(normalized, { pendingMention: true })) delete normalized._activation
      else if (isGroup) {
        try {
          groupAllowed = Boolean(await this._currentParticipants(normalized))
          if (!groupAllowed) delete normalized._activation
        } catch (error) {
          // The container's durable queue rechecks membership before every webhook
          // attempt. Keep the candidate on lookup failure, never on a confirmed denial.
          this._logError('Group membership check deferred to delivery', error)
        }
      }
    }
    normalized.senderRole = senderRoleForMessage(normalized, this.ownerIdentities.ownerIds)
    const isNew = await this._queueStoreWrite(() => {
      if (this.ownerOnly && this._findMessage(chatId, normalized.id)) return false
      const voiceId = this._voiceTarget(normalized)
      const candidates = this._voiceCandidates(normalized)
      if (voiceId) {
        normalized._voice = { id: voiceId, ...(voiceId === normalized.id ? { until: Date.now() + VOICE_WAIT_MS } : {}) }
      } else if (candidates.length > 0) {
        normalized._voiceCandidates = candidates
      }
      return this.store.storeIncoming(normalized, isGroup ? null : normalized.pushName, mediaDownload)
    })
    if (!isNew) return
    if (!this.accessPolicy.valid || !this.accessPolicy.autoReplyEnabled) return
    const replyCutoff = isGroup
      ? this.accessPolicy.groupRepliesAfter
      : this.accessPolicy.privateRepliesAfter
    if (replyCutoff !== null && normalized.timestamp <= replyCutoff) return
    const { autoReplySent, ...eventMessage } = this._messageView(normalized, { groupAllowed })
    if (this.ownerOnly && !eventMessage.replyAllowed && !this._awaitsTranscription(normalized)) {
      if (isGroup && this._conversationAllows(normalized, { pendingMention: true })) {
        this.emit('pendingMention', eventMessage)
      }
      return
    }
    const key = { ...raw.key }
    this.emit('message', {
      ...eventMessage,
      media: eventMessage.media ? { ...eventMessage.media } : null
    }, ({ queued }) => {
      if (queued > 0) {
        if (!isGroup) this._beginFeedback(socket, key, normalized.timestamp)
      } else if (this._awaitsTranscription(normalized)) {
        this._releaseVoice(normalized).catch((error) => this._logError('Failed to release voice note', error))
      }
    })
  }

  async _onChats(chats) {
    if (!Array.isArray(chats)) return
    await this._mutateStore(() => {
      for (const chat of chats) {
        const id = chat?.id
        if (typeof id !== 'string' || !(USER_JID.test(id) || GROUP_JID.test(id) || LID_JID.test(id))) continue
        const timestamp = chat.conversationTimestamp ?? chat.lastMessageRecvTimestamp
        this.store.putChat({
          id,
          name: boundedString(chat.name, 256, 1024),
          updatedAt: timestamp === undefined ? undefined : toTimestampMs(timestamp)
        })
      }
    })
  }

  _scheduleRetention(minDelay = 1) {
    clearTimeout(this.retentionTimer)
    this.retentionTimer = null
    const oldest = this.store.data.messages.at(-1)
    if (!this.started || !oldest) return
    const delay = Math.max(minDelay, oldest.timestamp + this.store.retentionMs - Date.now())
    this.retentionTimer = setTimeout(() => {
      this._queueStoreWrite(() => this.store.persist()).catch((error) => {
        this._logError('Failed to expire stored WhatsApp messages', error)
        this._scheduleRetention(60_000)
      })
    }, Math.min(delay, 2_147_483_647))
    this.retentionTimer.unref?.()
  }

  _queueStoreWrite(write) {
    const operation = this.mutationQueue.then(async () => {
      const result = await write()
      this._scheduleRetention()
      return result
    })
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  _mutateStore(mutator) {
    return this._queueStoreWrite(async () => {
      const result = mutator()
      await this.store.persist()
      return result
    })
  }

  async _hardenAuthFiles() {
    await chmod(this.authDir, 0o700)
    const entries = await readdir(this.authDir, { withFileTypes: true })
    await Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => chmod(join(this.authDir, entry.name), 0o600)))
  }

  _logError(message, error) {
    this.logger?.error?.({ err: safeError(error) }, message)
  }
}
