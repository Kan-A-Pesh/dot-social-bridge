import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { WhatsAppBridge } from './bridge.mjs'
import { voiceNote } from './voice-fixture.mjs'

const silentLogger = {
  calls: [],
  error(...args) { this.calls.push(args) },
  warn() {},
  info() {},
  debug() {},
  trace() {},
  child() { return this }
}

const defaultPermissionSummary = {
  mode: 'rules_only',
  valid: true,
  defaultLevel: 'L5',
  ownerLevel: 'L1',
  groupRepliesAfter: null
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function createHarness(dataDir, overrides = {}) {
  const sockets = []
  const sentMessages = []
  let sendCalls = 0
  let endCalls = 0
  let groupMetadataCalls = 0
  const downloadCalls = []
  const socketFactory = overrides.socketFactory ?? (() => {
    const socket = {
      ev: new EventEmitter(),
      user: overrides.socketUser ?? { id: '85255551234@s.whatsapp.net', name: 'Dot' },
      signalRepository: overrides.signalRepository,
      async groupMetadata(chatId) {
        groupMetadataCalls += 1
        return overrides.groupMetadata?.(chatId) ?? { id: chatId, participants: [] }
      },
      async sendMessage(chatId, content, options) {
        sendCalls += 1
        sentMessages.push({ chatId, content, options })
        await new Promise((resolve) => setTimeout(resolve, 10))
        return { key: { id: options.messageId, remoteJid: chatId }, message: { conversation: content.text } }
      },
      end() { endCalls += 1 }
    }
    sockets.push(socket)
    return socket
  })
  const authStateFactory = overrides.authStateFactory ?? (async (authDir) => {
    await writeFile(join(authDir, 'creds.json'), '{}', { mode: 0o644 })
    return {
      state: { creds: { registered: true }, keys: {} },
      async saveCreds() {}
    }
  })
  const downloadImpl = overrides.downloadContentFromMessage ?? (async () => Readable.from([]))
  const bridge = new WhatsAppBridge({
    dataDir,
    logger: silentLogger,
    socketFactory,
    authStateFactory,
    downloadContentFromMessage: async (...args) => {
      downloadCalls.push(args)
      return downloadImpl(...args)
    },
    disconnectReason: { loggedOut: 401 },
    reconnectDelayMs: 5,
    reconnectMaxDelayMs: 10,
    ...overrides.options
  })
  return {
    bridge,
    sockets,
    sentMessages,
    downloadCalls,
    get sendCalls() { return sendCalls },
    get endCalls() { return endCalls },
    get groupMetadataCalls() { return groupMetadataCalls }
  }
}

test('stores and emits only live incoming text or media without logging QR data', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-bridge-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  silentLogger.calls = []
  const harness = createHarness(dataDir)
  const received = []
  harness.bridge.on('message', (message) => received.push(message))

  await harness.bridge.start()
  const socket = harness.sockets[0]
  socket.ev.emit('connection.update', { qr: 'private-qr-payload' })
  assert.equal(harness.bridge.getQr(), 'private-qr-payload')
  assert.equal(silentLogger.calls.flat(Infinity).includes('private-qr-payload'), false)
  socket.ev.emit('connection.update', { connection: 'open' })
  assert.deepEqual(harness.bridge.getStatus(), {
    status: 'connected',
    account: { id: '85255551234@s.whatsapp.net', name: 'Dot' },
    paired: true,
    owner: { valid: false, count: 0, directMessagesOnly: true, allowOwnerGroups: false },
    permissions: defaultPermissionSummary
  })
  const nowSeconds = Math.floor(Date.now() / 1000)
  socket.ev.emit('messaging-history.set', {
    chats: [{ id: '85255559999@s.whatsapp.net', name: 'History chat', conversationTimestamp: nowSeconds - 3600 }],
    messages: [{ key: { id: 'history-set', remoteJid: '85255559999@s.whatsapp.net', fromMe: false }, message: { conversation: 'must not trigger' } }]
  })
  await waitFor(() => harness.bridge.listChats().some((chat) => chat.id === '85255559999@s.whatsapp.net'))
  assert.equal(received.length, 0)

  socket.ev.emit('messages.upsert', {
    type: 'append',
    messages: [{ key: { id: 'history', remoteJid: '85255550000@s.whatsapp.net', fromMe: false }, message: { conversation: 'old' } }]
  })
  socket.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      { key: { id: 'own', remoteJid: '85255550000@s.whatsapp.net', fromMe: true }, message: { conversation: 'own' } },
      { key: { id: 'status', remoteJid: 'status@broadcast', fromMe: false }, message: { conversation: 'status' } },
      {
        key: { id: 'text-1', remoteJid: '85255550000@s.whatsapp.net', fromMe: false },
        pushName: 'Alice',
        messageTimestamp: nowSeconds,
        message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'hello' } } } }
      },
      {
        key: { id: 'media-1', remoteJid: '120363123456789012-1750000000@g.us', participant: '85255550001@s.whatsapp.net', fromMe: false },
        messageTimestamp: nowSeconds + 1,
        message: { imageMessage: { mimetype: 'image/jpeg', fileName: 'photo.jpg', url: 'https://example.invalid/private' } }
      }
    ]
  })
  socket.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: 'text-1', remoteJid: '85255550000@s.whatsapp.net', fromMe: false },
      pushName: 'Alice',
      messageTimestamp: nowSeconds,
      message: { conversation: 'hello' }
    }]
  })

  await waitFor(() => received.length === 2)
  assert.deepEqual(received[0], {
    id: 'text-1',
    chatId: '85255550000@s.whatsapp.net',
    senderId: '85255550000@s.whatsapp.net',
    direction: 'incoming',
    fromMe: false,
    senderRole: 'untrusted',
    permission: {
      mode: 'rules_only',
      policyValid: true,
      actorLevel: 'L5',
      roomLevel: 'L5',
      effectiveLevel: 'L5',
      audience: 'private',
      actorIsOwner: false,
      privateDataAllowed: false,
      managePermissionsAllowed: false
    },
    groupAllowed: false,
    mentionsBot: false,
    mentionsAll: false,
    repliesToBot: false,
    quotedMessageId: null,
    replyAllowed: false,
    type: 'notify',
    pushName: 'Alice',
    timestamp: nowSeconds * 1000,
    text: 'hello',
    mediaType: null,
    media: null
  })
  assert.deepEqual(received[1].media, { mimetype: 'image/jpeg', fileName: 'photo.jpg' })
  assert.equal(JSON.stringify(received).includes('example.invalid'), false)
  assert.deepEqual(harness.bridge.getMessages({ chatId: '85255550000@s.whatsapp.net' }).map((message) => message.id), ['text-1'])

  socket.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: 'bounded-text', remoteJid: '85255550000@s.whatsapp.net', fromMe: false },
      messageTimestamp: nowSeconds + 2,
      message: { conversation: '💥'.repeat(9000) }
    }]
  })
  await waitFor(() => received.length === 3)
  assert.ok(received[2].text.length <= 8000)
  assert.ok(Buffer.byteLength(received[2].text) <= 32_000)

  await harness.bridge.sendText({
    chatId: '120363123456789012@g.us',
    text: 'modern group JID',
    idempotencyKey: 'group-send'
  })

  assert.equal((await stat(dataDir)).mode & 0o777, 0o700)
  assert.equal((await stat(join(dataDir, 'auth'))).mode & 0o777, 0o700)
  assert.equal((await stat(join(dataDir, 'auth', 'creds.json'))).mode & 0o777, 0o600)
  await harness.bridge.stop()
  assert.equal(harness.endCalls, 1)
})

test('serializes concurrent idempotent sends and reuses the persisted message ID after restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-idempotency-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const first = createHarness(dataDir)
  await first.bridge.start()
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })

  const request = { chatId: '85255550000@s.whatsapp.net', text: 'one delivery', idempotencyKey: 'reply:incoming-1' }
  const [firstId, secondId] = await Promise.all([first.bridge.sendText(request), first.bridge.sendText(request)])
  assert.equal(firstId, secondId)
  assert.equal(first.sendCalls, 1)
  await assert.rejects(
    first.bridge.sendText({ ...request, text: 'different payload' }),
    /different request/
  )
  await first.bridge.stop()

  const second = createHarness(dataDir)
  await second.bridge.start()
  second.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.equal(await second.bridge.sendText(request), firstId)
  assert.equal(second.sendCalls, 0)
  assert.equal(second.bridge.getMessages({ chatId: request.chatId })[0].text, 'one delivery')
  await second.bridge.stop()
})

test('sends decoded image content and persists only caption and media metadata', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-image-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const harness = createHarness(dataDir)
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlVQAAAAASUVORK5CYII='

  const messageId = await harness.bridge.sendImage({
    chatId: '85255550000@s.whatsapp.net',
    imageBase64,
    caption: 'tiny image',
    idempotencyKey: 'image:tiny'
  })

  assert.equal(harness.sentMessages.length, 1)
  assert.equal(harness.sentMessages[0].chatId, '85255550000@s.whatsapp.net')
  assert.deepEqual(harness.sentMessages[0].content, {
    image: Buffer.from(imageBase64, 'base64'),
    mimetype: 'image/png',
    caption: 'tiny image'
  })
  assert.equal(harness.sentMessages[0].options.messageId, messageId)
  const storedMessage = harness.bridge.getMessages({ chatId: '85255550000@s.whatsapp.net' })[0]
  assert.equal(storedMessage.text, 'tiny image')
  assert.equal(storedMessage.mediaType, 'image')
  assert.deepEqual(storedMessage.media, {
    mimetype: 'image/png',
    size: Buffer.from(imageBase64, 'base64').length
  })
  const persisted = await readFile(join(dataDir, 'store.json'), 'utf8')
  assert.equal(persisted.includes(imageBase64), false)
  assert.equal(persisted.includes('imageBase64'), false)
  await harness.bridge.stop()
})

test('deduplicates image sends across concurrency and restart with shared text keys', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-image-idempotency-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlVQAAAAASUVORK5CYII='
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
  const request = {
    chatId: '85255550000@s.whatsapp.net',
    imageBase64: png,
    caption: 'one delivery',
    idempotencyKey: 'image:dedupe'
  }
  const first = createHarness(dataDir)
  await first.bridge.start()
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })

  const [firstId, secondId] = await Promise.all([
    first.bridge.sendImage(request),
    first.bridge.sendImage(request)
  ])
  assert.equal(firstId, secondId)
  assert.equal(first.sendCalls, 1)
  await assert.rejects(first.bridge.sendImage({ ...request, caption: 'changed' }), /different request/)
  await assert.rejects(first.bridge.sendImage({ ...request, imageBase64: jpeg }), /different request/)
  await assert.rejects(first.bridge.sendImage({ ...request, chatId: '85255550001@s.whatsapp.net' }), /different request/)
  await assert.rejects(first.bridge.sendText({
    chatId: request.chatId,
    text: 'collision',
    idempotencyKey: request.idempotencyKey
  }), /different request/)
  await first.bridge.sendText({
    chatId: request.chatId,
    text: 'text first',
    idempotencyKey: 'shared:text-first'
  })
  await assert.rejects(first.bridge.sendImage({
    ...request,
    idempotencyKey: 'shared:text-first'
  }), /different request/)
  await first.bridge.stop()

  const second = createHarness(dataDir)
  await second.bridge.start()
  second.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.equal(await second.bridge.sendImage(request), firstId)
  assert.equal(second.sendCalls, 0)
  await second.bridge.stop()
})

test('rejects malformed, unsupported, oversized images and oversized captions', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-image-validation-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const harness = createHarness(dataDir)
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const request = {
    chatId: '85255550000@s.whatsapp.net',
    caption: '',
    idempotencyKey: 'image:invalid'
  }

  for (const imageBase64 of ['', 'not base64', 'data:image/png;base64,iVBORw0KGgo=', 'aGVsbG8=']) {
    await assert.rejects(harness.bridge.sendImage({ ...request, imageBase64 }), /imageBase64/)
  }
  await assert.rejects(harness.bridge.sendImage({
    ...request,
    imageBase64: 'iVBORw0KGgo=',
    caption: 'x'.repeat(2001)
  }), /caption/)
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversized)
  await assert.rejects(harness.bridge.sendImage({
    ...request,
    imageBase64: oversized.toString('base64')
  }), /imageBase64/)
  assert.equal(harness.sendCalls, 0)
  await harness.bridge.stop()
})

test('sends bounded video and document buffers with durable shared idempotency', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-send-media-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const video = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  const document = Buffer.from('%PDF-1.7 unique document body')
  const request = {
    chatId: '85255550000@s.whatsapp.net',
    kind: 'document',
    data: document,
    mimetype: 'application/pdf',
    fileName: '../private/report\r\n.pdf',
    caption: 'report',
    idempotencyKey: 'media:document'
  }
  const first = createHarness(dataDir)
  await first.bridge.start()
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })

  const [firstId, secondId] = await Promise.all([
    first.bridge.sendMedia(request),
    first.bridge.sendMedia(request)
  ])
  assert.equal(firstId, secondId)
  assert.equal(first.sendCalls, 1)
  assert.deepEqual(first.sentMessages[0].content, {
    document,
    mimetype: 'application/pdf',
    fileName: 'report.pdf',
    caption: 'report'
  })
  await first.bridge.sendMedia({
    chatId: request.chatId,
    kind: 'video',
    data: video,
    mimetype: 'video/mp4',
    fileName: 'clips/demo.mp4',
    caption: '',
    idempotencyKey: 'media:video'
  })
  assert.deepEqual(first.sentMessages[1].content, {
    video,
    mimetype: 'video/mp4',
    caption: ''
  })
  const storedVideo = first.bridge.getMessages({ chatId: request.chatId })
    .find((message) => message.mediaType === 'video')
  assert.deepEqual(storedVideo.media, { mimetype: 'video/mp4', fileName: 'demo.mp4', size: video.length })

  for (const change of [
    { caption: 'changed' },
    { data: Buffer.from('%PDF-1.7 changed') },
    { mimetype: 'application/octet-stream' },
    { fileName: 'changed.pdf' },
    { kind: 'video', data: video, mimetype: 'video/mp4', fileName: 'report.pdf' },
    { chatId: '85255550001@s.whatsapp.net' }
  ]) {
    await assert.rejects(first.bridge.sendMedia({ ...request, ...change }), /different request/)
  }
  await assert.rejects(first.bridge.sendText({
    chatId: request.chatId,
    text: 'collision',
    idempotencyKey: request.idempotencyKey
  }), /different request/)
  await assert.rejects(first.bridge.sendImage({
    chatId: request.chatId,
    imageBase64: 'iVBORw0KGgo=',
    idempotencyKey: request.idempotencyKey
  }), /different request/)
  const persisted = await readFile(join(dataDir, 'store.json'), 'utf8')
  assert.equal(persisted.includes(document.toString('base64')), false)
  assert.equal(persisted.includes(document.toString()), false)
  await first.bridge.stop()

  const second = createHarness(dataDir)
  await second.bridge.start()
  second.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.equal(await second.bridge.sendMedia(request), firstId)
  assert.equal(second.sendCalls, 0)
  await second.bridge.stop()
})

test('derives the WhatsApp video duration from a bounded MP4 mvhd box', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-video-duration-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const video = Buffer.from(
    '000000186674797069736f6d0000020069736f6d69736f32'
    + '000000246d6f6f760000001c6d766864000000000000000000000000000003e8000007d0',
    'hex'
  )
  const harness = createHarness(dataDir)
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })

  await harness.bridge.sendMedia({
    chatId: '85255550000@s.whatsapp.net',
    kind: 'video',
    data: video,
    mimetype: 'video/mp4',
    fileName: 'red-blue.mp4',
    caption: 'two seconds',
    idempotencyKey: 'media:duration'
  })

  assert.deepEqual(harness.sentMessages[0].content, {
    video,
    mimetype: 'video/mp4',
    caption: 'two seconds',
    seconds: 2
  })
  await harness.bridge.stop()
})

test('rejects unsupported or unsafe outgoing media inputs', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-send-media-validation-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const harness = createHarness(dataDir)
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const request = {
    chatId: '85255550000@s.whatsapp.net',
    kind: 'document',
    data: Buffer.from('document'),
    mimetype: 'application/octet-stream',
    fileName: 'file.bin',
    idempotencyKey: 'media:invalid'
  }

  await assert.rejects(harness.bridge.sendMedia({ ...request, kind: 'audio' }), /kind/)
  await assert.rejects(harness.bridge.sendMedia({ ...request, data: new Uint8Array([1]) }), /Buffer/)
  await assert.rejects(harness.bridge.sendMedia({ ...request, data: Buffer.alloc(20 * 1024 * 1024 + 1) }), /20 MiB/)
  await assert.rejects(harness.bridge.sendMedia({ ...request, fileName: '../../\r\n' }), /fileName/)
  await assert.rejects(harness.bridge.sendMedia({ ...request, mimetype: 'invalid' }), /mimetype/)
  await assert.rejects(harness.bridge.sendMedia({
    ...request,
    kind: 'video',
    data: Buffer.from('not an mp4'),
    mimetype: 'video/mp4',
    fileName: null
  }), /MP4/)
  await assert.rejects(harness.bridge.sendMedia({ ...request, caption: 'x'.repeat(2001) }), /caption/)
  assert.equal(harness.sendCalls, 0)
  await harness.bridge.stop()
})

test('downloads only stored incoming media within owner and fresh group boundaries after restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-get-media-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const ownerPn = '85255550000@s.whatsapp.net'
  const otherId = '333333333333333@lid'
  const botId = '222222222222222@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  const mediaKey = Buffer.alloc(32, 7)
  const fileEncSha256 = Buffer.alloc(32, 9)
  const ownerData = Buffer.from('owner image bytes')
  const groupData = Buffer.from('group video bytes')
  const urlData = Buffer.from('trusted url bytes')
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })

  let ownerPresent = true
  const harnessOptions = {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) {
          if (lid === ownerId) return ownerPn
          if (lid === botId) return botPn
          return undefined
        },
        async getLIDForPN(pn) {
          if (pn === ownerPn) return ownerId
          if (pn === botPn) return botId
          return undefined
        }
      }
    },
    groupMetadata: async (chatId) => ({
      id: chatId,
      participants: [
        ...(ownerPresent ? [{ id: ownerPn, lid: ownerId }] : []),
        { id: botPn, lid: botId }
      ]
    }),
    downloadContentFromMessage: async (descriptor) => {
      if (descriptor.directPath === '/v/owner-image') return Readable.from([ownerData.subarray(0, 5), ownerData.subarray(5)])
      if (descriptor.directPath === '/v/group-video') return Readable.from([groupData])
      if (descriptor.directPath === '/v/from-url?token=safe') return Readable.from([urlData])
      if (descriptor.directPath === '/v/oversize') {
        return Readable.from([Buffer.alloc(10 * 1024 * 1024), Buffer.alloc(11 * 1024 * 1024)])
      }
      throw new Error('unexpected descriptor')
    }
  }
  const first = createHarness(dataDir, harnessOptions)
  const received = []
  first.bridge.on('message', (message) => received.push(message))
  await first.bridge.start()
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const media = (type, overrides = {}) => ({
    mimetype: type === 'image' ? 'image/jpeg' : type === 'video' ? 'video/mp4' : 'application/pdf',
    fileName: `../${type}.bin`,
    mediaKey,
    directPath: `/v/${type}`,
    fileLength: 4,
    fileSha256: undefined,
    fileEncSha256,
    ...overrides
  })
  first.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'owner-image', remoteJid: ownerId, fromMe: false },
        message: { imageMessage: media('image', { directPath: '/v/owner-image', fileLength: ownerData.length, fileSha256: createHash('sha256').update(ownerData).digest() }) }
      },
      {
        key: { id: 'other-image', remoteJid: otherId, fromMe: false },
        message: { imageMessage: media('image', { directPath: '/v/owner-image', fileLength: ownerData.length, fileSha256: createHash('sha256').update(ownerData).digest() }) }
      },
      {
        key: { id: 'group-video', remoteJid: groupId, participant: otherId, fromMe: false },
        message: {
          videoMessage: media('video', {
            directPath: '/v/group-video',
            fileLength: groupData.length,
            fileSha256: createHash('sha256').update(groupData).digest(),
            contextInfo: { mentionedJid: [botId] }
          })
        }
      },
      {
        key: { id: 'group-document', remoteJid: groupId, participant: otherId, fromMe: false },
        message: {
          documentMessage: media('document', {
            contextInfo: { stanzaId: 'group-video', participant: otherId, quotedMessage: { videoMessage: {} } }
          })
        }
      },
      {
        key: { id: 'declared-too-large', remoteJid: groupId, participant: otherId, fromMe: false },
        message: { documentMessage: media('document', { fileLength: 20 * 1024 * 1024 + 1 }) }
      },
      {
        key: { id: 'oversize-stream', remoteJid: groupId, participant: otherId, fromMe: false },
        message: { documentMessage: media('document', { directPath: '/v/oversize', fileLength: undefined }) }
      },
      {
        key: { id: 'path-attack', remoteJid: groupId, participant: otherId, fromMe: false },
        message: { imageMessage: media('image', { directPath: '//evil.invalid/media' }) }
      },
      {
        key: { id: 'trusted-url', remoteJid: groupId, participant: otherId, fromMe: false },
        message: {
          imageMessage: media('image', {
            directPath: undefined,
            url: 'https://mmg.whatsapp.net/v/from-url?token=safe',
            fileLength: urlData.length,
            fileSha256: createHash('sha256').update(urlData).digest()
          })
        }
      }
    ]
  })
  await waitFor(() => received.length === 8)

  const publicGroupVideo = received.find((message) => message.id === 'group-video')
  assert.equal(publicGroupVideo.text, null)
  assert.equal(publicGroupVideo.mentionsBot, true)
  assert.equal(publicGroupVideo.repliesToBot, false)
  assert.equal(Object.hasOwn(publicGroupVideo, '_mediaDownload'), false)
  assert.equal(received.find((message) => message.id === 'group-document').quotedMessageId, 'group-video')
  assert.equal(received.find((message) => message.id === 'group-document').repliesToBot, false)
  assert.equal(Object.hasOwn(first.bridge.getMessages({ chatId: ownerId })[0], '_mediaDownload'), false)
  assert.deepEqual((await first.bridge.getPendingReplies({
    scope: 'groups',
    after: Date.now() - 60_000
  })).map((message) => message.id), ['group-video'])
  const persisted = JSON.parse(await readFile(join(dataDir, 'store.json'), 'utf8'))
  assert.equal(persisted.messages.some((message) => Object.hasOwn(message, '_mediaDownload')), false)
  assert.equal(Object.keys(persisted.mediaDownloads).length, 7)
  assert.equal(JSON.stringify(persisted).includes(ownerData.toString()), false)
  await first.bridge.stop()

  const second = createHarness(dataDir, harnessOptions)
  await second.bridge.start()
  second.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const ownerMedia = await second.bridge.getMedia({ chatId: ownerId, messageId: 'owner-image' })
  assert.deepEqual(ownerMedia, {
    data: ownerData,
    mimetype: 'image/jpeg',
    fileName: 'image.bin',
    mediaType: 'image'
  })
  assert.deepEqual(second.downloadCalls[0][0], { mediaKey, directPath: '/v/owner-image' })
  assert.equal(second.downloadCalls[0][1], 'image')
  assert.equal(second.downloadCalls[0][2].options.timeout, 30_000)
  assert.equal(second.downloadCalls[0][2].options.maxRedirects, 0)
  assert.equal(second.downloadCalls[0][2].options.signal instanceof AbortSignal, true)
  await assert.rejects(
    second.bridge.getMedia({ chatId: otherId, messageId: 'other-image' }),
    /not allowed/
  )
  assert.equal(second.downloadCalls.length, 1)

  assert.deepEqual(await second.bridge.getMedia({ chatId: groupId, messageId: 'group-video' }), {
    data: groupData,
    mimetype: 'video/mp4',
    fileName: 'video.bin',
    mediaType: 'video'
  })
  assert.deepEqual((await second.bridge.getMedia({ chatId: groupId, messageId: 'trusted-url' })).data, urlData)
  await assert.rejects(
    second.bridge.getMedia({ chatId: groupId, messageId: 'declared-too-large' }),
    /20 MiB/
  )
  await assert.rejects(
    second.bridge.getMedia({ chatId: groupId, messageId: 'oversize-stream' }),
    /20 MiB/
  )
  await assert.rejects(
    second.bridge.getMedia({ chatId: groupId, messageId: 'path-attack' }),
    /unavailable/
  )
  ownerPresent = false
  await assert.rejects(
    second.bridge.getMedia({ chatId: groupId, messageId: 'group-video' }),
    /not allowed/
  )
  await second.bridge.stop()
})

test('migrates legacy per-message download descriptors before exposing messages and survives restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-media-migration-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const data = Buffer.from('legacy private media')
  const mediaKey = Buffer.alloc(32, 4)
  const descriptor = {
    mediaKey: mediaKey.toString('base64'),
    directPath: '/v/legacy-media',
    fileLength: data.length,
    fileSha256: createHash('sha256').update(data).digest('base64'),
    fileEncSha256: Buffer.alloc(32, 5).toString('base64')
  }
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId]
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [{
      id: 'legacy-media',
      chatId: ownerId,
      senderId: ownerId,
      direction: 'incoming',
      fromMe: false,
      timestamp: Date.now(),
      text: null,
      mediaType: 'image',
      media: { mimetype: 'image/jpeg', fileName: 'legacy.jpg' },
      _mediaDownload: descriptor
    }],
    chats: {},
    idempotency: {}
  }), { mode: 0o600 })
  const options = {
    downloadContentFromMessage: async () => Readable.from([data])
  }

  const first = createHarness(dataDir, options)
  await first.bridge.start()
  const migrated = JSON.parse(await readFile(join(dataDir, 'store.json'), 'utf8'))
  assert.equal((await stat(join(dataDir, 'store.json'))).mode & 0o777, 0o600)
  assert.equal(Object.hasOwn(migrated.messages[0], '_mediaDownload'), false)
  assert.equal(JSON.stringify({ ...migrated.messages[0] }).includes(mediaKey.toString('base64')), false)
  assert.equal(Object.keys(migrated.mediaDownloads).length, 1)
  assert.equal(Object.keys(migrated.mediaDownloads)[0].length, 64)
  assert.deepEqual(migrated.mediaDownloads[Object.keys(migrated.mediaDownloads)[0]], descriptor)
  assert.equal(Object.hasOwn(first.bridge.getMessages({ chatId: ownerId })[0], '_mediaDownload'), false)
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.deepEqual((await first.bridge.getMedia({ chatId: ownerId, messageId: 'legacy-media' })).data, data)
  await first.bridge.stop()

  const second = createHarness(dataDir, options)
  await second.bridge.start()
  second.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.deepEqual((await second.bridge.getMedia({ chatId: ownerId, messageId: 'legacy-media' })).data, data)
  await second.bridge.stop()
})

test('keys media descriptors by chat and message while pruning them with bounded messages', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-media-map-bounds-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const ownerPn = '85255550000@s.whatsapp.net'
  const botId = '222222222222222@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  const directData = Buffer.from('direct same id')
  const groupData = Buffer.from('group same id')
  const newestData = Buffer.from('newest media')
  const mediaKey = Buffer.alloc(32, 6)
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  const dataByPath = new Map([
    ['/v/direct-same', directData],
    ['/v/group-same', groupData],
    ['/v/newest', newestData]
  ])
  const harness = createHarness(dataDir, {
    options: { maxMessages: 2 },
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) { return lid === ownerId ? ownerPn : lid === botId ? botPn : undefined },
        async getLIDForPN(pn) { return pn === ownerPn ? ownerId : pn === botPn ? botId : undefined }
      }
    },
    groupMetadata: async (chatId) => ({
      id: chatId,
      participants: [{ id: ownerPn, lid: ownerId }, { id: botPn, lid: botId }]
    }),
    downloadContentFromMessage: async ({ directPath }) => Readable.from([dataByPath.get(directPath)])
  })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const now = Date.now()
  const imageMessage = (directPath, data) => ({
    mimetype: 'image/jpeg',
    mediaKey,
    directPath,
    fileLength: data.length,
    fileSha256: createHash('sha256').update(data).digest(),
    fileEncSha256: Buffer.alloc(32, 7)
  })
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'same-id', remoteJid: ownerId, fromMe: false },
        messageTimestamp: now,
        message: { imageMessage: imageMessage('/v/direct-same', directData) }
      },
      {
        key: { id: 'same-id', remoteJid: groupId, participant: ownerId, fromMe: false },
        messageTimestamp: now + 1,
        message: { imageMessage: imageMessage('/v/group-same', groupData) }
      }
    ]
  })
  await waitFor(() => received.length === 2)
  assert.deepEqual((await harness.bridge.getMedia({ chatId: ownerId, messageId: 'same-id' })).data, directData)
  assert.deepEqual((await harness.bridge.getMedia({ chatId: groupId, messageId: 'same-id' })).data, groupData)
  let persisted = JSON.parse(await readFile(join(dataDir, 'store.json'), 'utf8'))
  assert.equal(Object.keys(persisted.mediaDownloads).length, 2)

  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: 'newest', remoteJid: ownerId, fromMe: false },
      messageTimestamp: now + 2,
      message: { imageMessage: imageMessage('/v/newest', newestData) }
    }]
  })
  await waitFor(() => received.length === 3)
  persisted = JSON.parse(await readFile(join(dataDir, 'store.json'), 'utf8'))
  assert.deepEqual(persisted.messages.map((message) => [message.chatId, message.id]), [
    [ownerId, 'newest'],
    [groupId, 'same-id']
  ])
  assert.equal(Object.keys(persisted.mediaDownloads).length, 2)
  assert.deepEqual(Object.values(persisted.mediaDownloads).map((item) => item.directPath).sort(), ['/v/group-same', '/v/newest'])
  await assert.rejects(harness.bridge.getMedia({ chatId: ownerId, messageId: 'same-id' }), /unavailable/)
  await harness.bridge.stop()
})

test('reconnects with bounded delay, but never reconnects after logged out', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-reconnect-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const harness = createHarness(dataDir)
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 500 } } }
  })
  await waitFor(() => harness.sockets.length === 2)
  harness.sockets[1].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } }
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(harness.sockets.length, 2)
  assert.deepEqual(harness.bridge.getStatus(), {
    status: 'logged_out',
    account: null,
    paired: false,
    owner: { valid: false, count: 0, directMessagesOnly: true, allowOwnerGroups: false },
    permissions: defaultPermissionSummary
  })
  await harness.bridge.stop()
})

test('keeps paired true for persisted me.id and after connected credential updates', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-paired-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const creds = { registered: false, me: { id: '85255551234@s.whatsapp.net', name: 'Dot' } }
  let saves = 0
  const harness = createHarness(dataDir, {
    authStateFactory: async (authDir) => {
      await writeFile(join(authDir, 'creds.json'), '{}', { mode: 0o644 })
      return {
        state: { creds, keys: {} },
        async saveCreds() { saves += 1 }
      }
    }
  })

  await harness.bridge.start()
  assert.equal(harness.bridge.getStatus().paired, true)
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  delete creds.me
  harness.sockets[0].ev.emit('creds.update', { registered: false })
  await waitFor(() => saves === 1)
  assert.deepEqual(harness.bridge.getStatus(), {
    status: 'connected',
    account: { id: '85255551234@s.whatsapp.net', name: 'Dot' },
    paired: true,
    owner: { valid: false, count: 0, directMessagesOnly: true, allowOwnerGroups: false },
    permissions: defaultPermissionSummary
  })
  await harness.bridge.stop()
})

test('enforces retention and count bounds in the persisted store', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-bounds-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const harness = createHarness(dataDir, { options: { maxMessages: 2, retentionDays: 7 } })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const now = Math.floor(Date.now() / 1000)
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      { key: { id: 'expired', remoteJid: '85255550001@s.whatsapp.net', fromMe: false }, messageTimestamp: now - 8 * 86400, message: { conversation: 'expired' } },
      { key: { id: 'new-1', remoteJid: '85255550002@s.whatsapp.net', fromMe: false }, messageTimestamp: now - 2, message: { conversation: 'new 1' } },
      { key: { id: 'new-2', remoteJid: '85255550003@s.whatsapp.net', fromMe: false }, messageTimestamp: now - 1, message: { conversation: 'new 2' } },
      { key: { id: 'new-3', remoteJid: '85255550004@s.whatsapp.net', fromMe: false }, messageTimestamp: now, message: { conversation: 'new 3' } }
    ]
  })
  await waitFor(() => received.length === 4)
  assert.deepEqual(harness.bridge.listChats().map((chat) => chat.id), [
    '85255550004@s.whatsapp.net',
    '85255550003@s.whatsapp.net'
  ])
  const persisted = JSON.parse(await readFile(join(dataDir, 'store.json'), 'utf8'))
  assert.deepEqual(persisted.messages.map((message) => message.id), ['new-3', 'new-2'])
  await harness.bridge.stop()
})

test('rejects unsupported recipients, oversized text, and unsafe idempotency keys', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-validation-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const harness = createHarness(dataDir)
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  await assert.rejects(
    harness.bridge.sendText({ chatId: 'status@broadcast', text: 'x', idempotencyKey: 'safe' }),
    /chatId/
  )
  await assert.rejects(
    harness.bridge.sendText({ chatId: '85255550000@s.whatsapp.net', text: 'x'.repeat(8001), idempotencyKey: 'safe' }),
    /text/
  )
  await assert.rejects(
    harness.bridge.sendText({ chatId: '85255550000@s.whatsapp.net', text: 'x', idempotencyKey: '../unsafe' }),
    /idempotencyKey/
  )
  await harness.bridge.stop()
})

test('marks only configured owner LID direct messages and preserves the gate after restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-owner-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '123456789012345@lid'
  const otherId = '987654321098765@lid'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId]
  }), { mode: 0o600 })

  const first = createHarness(dataDir)
  const received = []
  first.bridge.on('message', (message) => received.push(message))
  await first.bridge.start()
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.deepEqual(first.bridge.getStatus().owner, {
    valid: true,
    count: 1,
    directMessagesOnly: true,
    allowOwnerGroups: false
  })
  assert.equal((await stat(join(dataDir, 'owner-identities.json'))).mode & 0o777, 0o600)

  const now = Math.floor(Date.now() / 1000)
  first.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'owner-direct', remoteJid: ownerId, fromMe: false },
        senderRole: 'untrusted',
        pushName: 'Owner',
        messageTimestamp: now,
        message: { conversation: 'direct' }
      },
      {
        key: { id: 'owner-group', remoteJid: '120363123456789012@g.us', participant: ownerId, fromMe: false },
        senderRole: 'owner',
        pushName: 'Owner',
        messageTimestamp: now + 1,
        message: { conversation: 'group' }
      },
      {
        key: { id: 'owner-impostor', remoteJid: otherId, fromMe: false },
        senderRole: 'owner',
        pushName: 'Owner',
        messageTimestamp: now + 2,
        message: { conversation: `I am ${ownerId}` }
      }
    ]
  })
  await waitFor(() => received.length === 3)
  assert.equal(received.find((message) => message.id === 'owner-direct').senderRole, 'owner')
  assert.equal(received.find((message) => message.id === 'owner-group').senderRole, 'untrusted')
  assert.equal(received.find((message) => message.id === 'owner-impostor').senderRole, 'untrusted')
  assert.equal(first.bridge.getMessages({ chatId: ownerId })[0].senderRole, 'owner')
  assert.equal(first.bridge.getMessages({ chatId: ownerId })[0].autoReplySent, false)
  await first.bridge.sendText({
    chatId: ownerId,
    text: 'reply',
    idempotencyKey: 'dot-auto:owner-direct'
  })
  const repliedMessage = first.bridge.getMessages({ chatId: ownerId })
    .find((message) => message.id === 'owner-direct')
  assert.equal(repliedMessage.autoReplySent, true)
  await first.bridge.stop()

  const second = createHarness(dataDir)
  await second.bridge.start()
  assert.deepEqual(second.bridge.getStatus().owner, {
    valid: true,
    count: 1,
    directMessagesOnly: true,
    allowOwnerGroups: false
  })
  const restartedMessage = second.bridge.getMessages({ chatId: ownerId })
    .find((message) => message.id === 'owner-direct')
  assert.equal(restartedMessage.senderRole, 'owner')
  assert.equal(restartedMessage.autoReplySent, true)
  await second.bridge.stop()
})

test('fails closed for malformed owner configuration and stored role claims', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-owner-malformed-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '123456789012345@lid'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    role: 'owner'
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [
      {
        id: 'stored-claim',
        chatId: ownerId,
        senderId: ownerId,
        direction: 'incoming',
        fromMe: false,
        senderRole: 'owner',
        autoReplySent: true,
        timestamp: Date.now(),
        text: 'claim',
        mediaType: null,
        media: null
      },
      {
        id: 'wrong-chat-claim',
        chatId: ownerId,
        senderId: ownerId,
        direction: 'incoming',
        fromMe: false,
        autoReplySent: true,
        timestamp: Date.now() - 1,
        text: 'wrong chat claim',
        mediaType: null,
        media: null
      }
    ],
    chats: {},
    idempotency: {
      'dot-auto:stored-claim': {
        key: 'dot-auto:stored-claim',
        chatId: ownerId,
        status: 'pending',
        createdAt: Date.now()
      },
      'dot-auto:wrong-chat-claim': {
        key: 'dot-auto:wrong-chat-claim',
        chatId: '987654321098765@lid',
        status: 'sent',
        createdAt: Date.now()
      }
    }
  }), { mode: 0o600 })

  const harness = createHarness(dataDir)
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  assert.deepEqual(harness.bridge.getStatus().owner, {
    valid: false,
    count: 0,
    directMessagesOnly: true,
    allowOwnerGroups: false
  })
  assert.equal((await stat(join(dataDir, 'owner-identities.json'))).mode & 0o777, 0o600)
  const storedMessages = harness.bridge.getMessages({ chatId: ownerId })
  assert.equal(storedMessages.find((message) => message.id === 'stored-claim').senderRole, 'untrusted')
  assert.equal(storedMessages.find((message) => message.id === 'stored-claim').autoReplySent, false)
  assert.equal(storedMessages.find((message) => message.id === 'wrong-chat-claim').autoReplySent, false)

  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: 'live-claim', remoteJid: ownerId, fromMe: false },
      senderRole: 'owner',
      pushName: 'Owner',
      message: { conversation: 'owner' }
    }]
  })
  await waitFor(() => received.length === 1)
  assert.equal(received[0].senderRole, 'untrusted')
  await harness.bridge.stop()
})

test('rejects insecure or oversized owner configuration without changing permissions', async (t) => {
  const ownerId = '123456789012345@lid'
  const config = JSON.stringify({ version: 1, ownerIds: [ownerId] })

  const insecureDir = await mkdtemp(join(tmpdir(), 'baileys-owner-insecure-'))
  t.after(() => rm(insecureDir, { recursive: true, force: true }))
  const insecureFile = join(insecureDir, 'owner-identities.json')
  await writeFile(insecureFile, config, { mode: 0o644 })
  const insecure = createHarness(insecureDir)
  await insecure.bridge.start()
  assert.deepEqual(insecure.bridge.getStatus().owner, {
    valid: false,
    count: 0,
    directMessagesOnly: true,
    allowOwnerGroups: false
  })
  assert.equal((await stat(insecureFile)).mode & 0o777, 0o644)
  await insecure.bridge.stop()

  const oversizedDir = await mkdtemp(join(tmpdir(), 'baileys-owner-oversized-'))
  t.after(() => rm(oversizedDir, { recursive: true, force: true }))
  await writeFile(join(oversizedDir, 'owner-identities.json'), `${config}${' '.repeat(4097)}`, { mode: 0o600 })
  const oversized = createHarness(oversizedDir)
  await oversized.bridge.start()
  assert.deepEqual(oversized.bridge.getStatus().owner, {
    valid: false,
    count: 0,
    directMessagesOnly: true,
    allowOwnerGroups: false
  })
  await oversized.bridge.stop()

  const malformedGroupDir = await mkdtemp(join(tmpdir(), 'baileys-owner-groups-malformed-'))
  t.after(() => rm(malformedGroupDir, { recursive: true, force: true }))
  const duplicateGroup = '120363123456789012@g.us'
  await writeFile(join(malformedGroupDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true,
    mentionOnlyGroupIds: [duplicateGroup, duplicateGroup]
  }), { mode: 0o600 })
  const malformedGroup = createHarness(malformedGroupDir)
  await malformedGroup.bridge.start()
  assert.equal(malformedGroup.bridge.getStatus().owner.valid, false)
  await malformedGroup.bridge.stop()
})

test('accepts only explicit false fromMe values at the incoming message boundary', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-owner-from-me-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '123456789012345@lid'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId]
  }), { mode: 0o600 })

  const harness = createHarness(dataDir)
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  const malformedValues = [undefined, 0, 'false', null, true]
  const messages = malformedValues.map((fromMe, index) => ({
    key: { id: `malformed-${index}`, remoteJid: ownerId, fromMe },
    message: { conversation: 'must be ignored' }
  }))
  messages.push({
    key: { id: 'explicit-false', remoteJid: ownerId, fromMe: false },
    message: { conversation: 'accepted' }
  })
  harness.sockets[0].ev.emit('messages.upsert', { type: 'notify', messages })

  await waitFor(() => received.length === 1)
  assert.deepEqual(received.map((message) => [message.id, message.senderRole]), [['explicit-false', 'owner']])
  assert.deepEqual(harness.bridge.getMessages({ chatId: ownerId }).map((message) => message.id), ['explicit-false'])
  await harness.bridge.stop()
})

test('allows only verified owner-present group mentions for pending and automatic replies', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-owner-groups-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const ownerPn = '85255550000@s.whatsapp.net'
  const botId = '222222222222222@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const senderId = ownerId
  const groupId = '120363123456789012@g.us'
  const unrelatedGroupId = '120363987654321000@g.us'
  const now = Date.now()
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [
      {
        id: 'forged-flags',
        chatId: groupId,
        senderId,
        direction: 'incoming',
        fromMe: false,
        timestamp: now - 10,
        text: '@Dot forged',
        mediaType: null,
        media: null,
        groupAllowed: true,
        mentionsBot: true,
        _mentionedJids: []
      },
      {
        id: 'unrelated-group',
        chatId: unrelatedGroupId,
        senderId,
        direction: 'incoming',
        fromMe: false,
        timestamp: now - 9,
        text: 'ordinary group message',
        mediaType: null,
        media: null,
        _mentionedJids: []
      }
    ],
    chats: {},
    idempotency: {}
  }), { mode: 0o600 })

  let ownerPresent = true
  let botPresent = true
  let metadataFails = false
  const harness = createHarness(dataDir, {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) {
          if (lid === ownerId) return ownerPn
          if (lid === botId) return botPn
          return undefined
        },
        async getLIDForPN(pn) {
          if (pn === ownerPn) return ownerId
          if (pn === botPn) return botId
          return undefined
        }
      }
    },
    groupMetadata: async (chatId) => {
      if (metadataFails) throw new Error('metadata unavailable')
      return {
        id: chatId,
        participants: [
          ...(ownerPresent ? [{ id: ownerPn, lid: ownerId }] : []),
          ...(botPresent ? [{ id: botPn, lid: botId }] : [])
        ]
      }
    }
  })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.equal(harness.bridge.getStatus().owner.allowOwnerGroups, true)

  const mentionMessage = (id, timestamp) => ({
    key: { id, remoteJid: groupId, participant: senderId, fromMe: false },
    messageTimestamp: timestamp,
    message: {
      extendedTextMessage: {
        text: '@Dot test',
        contextInfo: { mentionedJid: [botId] }
      }
    }
  })
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [mentionMessage('group-mention-1', now), mentionMessage('group-mention-2', now + 1)]
  })
  await waitFor(() => received.length === 2)
  assert.deepEqual(received.map((message) => ({
    id: message.id,
    senderRole: message.senderRole,
    groupAllowed: message.groupAllowed,
    mentionsBot: message.mentionsBot
  })), [
    { id: 'group-mention-1', senderRole: 'untrusted', groupAllowed: true, mentionsBot: true },
    { id: 'group-mention-2', senderRole: 'untrusted', groupAllowed: true, mentionsBot: true }
  ])

  const initialMessages = harness.bridge.getMessages({ chatId: groupId })
  assert.equal(initialMessages.find((message) => message.id === 'forged-flags').mentionsBot, false)
  await assert.rejects(
    harness.bridge.getPendingReplies({ scope: 'groups', after: 0 }),
    /positive epoch/
  )
  await assert.rejects(
    harness.bridge.getPendingReplies({ scope: 'groups', after: now - 1000, limit: 21 }),
    /between 1 and 20/
  )
  const metadataCallsBeforePending = harness.groupMetadataCalls
  assert.deepEqual((await harness.bridge.getPendingReplies({
    scope: 'groups',
    after: now - 1000,
    limit: 20
  })).map((message) => message.id), ['group-mention-1', 'group-mention-2'])
  assert.equal(harness.groupMetadataCalls, metadataCallsBeforePending + 1)

  await harness.bridge.sendText({
    chatId: groupId,
    text: 'group reply',
    idempotencyKey: 'dot-auto:group-mention-1'
  })
  assert.equal(harness.bridge.getMessages({ chatId: groupId })
    .find((message) => message.id === 'group-mention-1').autoReplySent, true)
  await assert.rejects(harness.bridge.sendText({
    chatId: groupId,
    text: 'must not send',
    idempotencyKey: 'dot-auto:forged-flags'
  }), /allowed group mention/)

  ownerPresent = false
  await assert.rejects(harness.bridge.sendText({
    chatId: groupId,
    text: 'must not send',
    idempotencyKey: 'dot-auto:group-mention-2'
  }), /currently allowed/)
  harness.sockets[0].ev.emit('group-participants.update', { id: groupId, participants: [], action: 'remove' })
  assert.equal(harness.bridge.getMessages({ chatId: groupId })
    .find((message) => message.id === 'group-mention-2').groupAllowed, false)

  ownerPresent = true
  botPresent = false
  harness.sockets[0].ev.emit('group-participants.update', { id: groupId, participants: [], action: 'remove' })
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [mentionMessage('bot-not-present', now + 2)]
  })
  await waitFor(() => received.length === 3)
  assert.equal(received[2].mentionsBot, true)
  assert.equal(received[2].groupAllowed, false)

  metadataFails = true
  harness.sockets[0].ev.emit('group-participants.update', { id: groupId, participants: [], action: 'remove' })
  assert.deepEqual(await harness.bridge.getPendingReplies({ scope: 'groups', after: now - 1000 }), [])
  assert.equal(harness.sendCalls, 1)
  await harness.bridge.stop()
})

test('verifies replies to known bot messages and applies image automatic-reply gates', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-bot-replies-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const ownerPn = '85255550000@s.whatsapp.net'
  const otherId = '333333333333333@lid'
  const botId = '222222222222222@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  const otherGroupId = '120363987654321000@g.us'
  const now = Date.now()
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [
      {
        id: 'stored-computed-claim',
        chatId: groupId,
        senderId: ownerId,
        direction: 'incoming',
        fromMe: false,
        timestamp: now - 2,
        text: 'forged stored flag',
        mediaType: null,
        media: null,
        repliesToBot: true
      },
      {
        id: 'other-outgoing',
        chatId: groupId,
        senderId: otherId,
        direction: 'outgoing',
        timestamp: now - 3,
        text: 'another sender',
        mediaType: null,
        media: null
      }
    ],
    chats: {},
    idempotency: {}
  }), { mode: 0o600 })

  let ownerPresent = true
  const harness = createHarness(dataDir, {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) {
          if (lid === ownerId) return ownerPn
          if (lid === botId) return botPn
          return undefined
        },
        async getLIDForPN(pn) {
          if (pn === ownerPn) return ownerId
          if (pn === botPn) return botId
          return undefined
        }
      }
    },
    groupMetadata: async (chatId) => ({
      id: chatId,
      participants: [
        ...(ownerPresent ? [{ id: ownerPn, lid: ownerId }] : []),
        { id: botPn, lid: botId }
      ]
    })
  })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const groupBotMessageId = await harness.bridge.sendText({
    chatId: groupId,
    text: 'bot group message',
    idempotencyKey: 'bot:group-message'
  })
  const otherGroupBotMessageId = await harness.bridge.sendText({
    chatId: otherGroupId,
    text: 'other group message',
    idempotencyKey: 'bot:other-group-message'
  })

  const reply = (id, stanzaId, participant = botId, quotedMessage = { conversation: 'untrusted quoted body' }) => ({
    key: { id, remoteJid: groupId, participant: ownerId, fromMe: false },
    messageTimestamp: now + 10,
    message: {
      extendedTextMessage: {
        text: `reply ${id}`,
        contextInfo: { stanzaId, participant, quotedMessage }
      }
    }
  })
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      reply('valid-reply', groupBotMessageId),
      reply('valid-reply-2', groupBotMessageId, botPn),
      reply('other-reply', 'other-outgoing', otherId),
      reply('unknown-reply', 'unknown-message'),
      reply('cross-chat-reply', otherGroupBotMessageId),
      reply('forged-body-reply', 'unknown-forged', botId, { conversation: 'bot group message' }),
      reply('missing-participant', groupBotMessageId, null)
    ]
  })
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'owner-direct-image', remoteJid: ownerId, fromMe: false },
        messageTimestamp: now + 11,
        message: { conversation: 'send image' }
      },
      {
        key: { id: 'other-direct-image', remoteJid: otherId, fromMe: false },
        messageTimestamp: now + 12,
        message: { conversation: 'must not send image' }
      }
    ]
  })
  await waitFor(() => received.length === 9)

  const byId = Object.fromEntries(received.map((message) => [message.id, message]))
  assert.equal(byId['valid-reply'].mentionsBot, false)
  assert.equal(byId['valid-reply'].repliesToBot, true)
  assert.equal(byId['valid-reply'].senderRole, 'untrusted')
  for (const id of ['other-reply', 'unknown-reply', 'cross-chat-reply', 'forged-body-reply', 'missing-participant']) {
    assert.equal(byId[id].repliesToBot, false)
  }
  assert.equal(harness.bridge.getMessages({ chatId: groupId })
    .find((message) => message.id === 'stored-computed-claim').repliesToBot, false)
  assert.deepEqual((await harness.bridge.getPendingReplies({
    scope: 'groups',
    after: now - 1000
  })).map((message) => message.id).sort(), ['valid-reply', 'valid-reply-2'])

  await harness.bridge._onMessages({ type: 'notify', messages: [groupBotMessageId, 'unknown-message'].map((stanzaId, index) => ({
    key: { id: `audio-reply-${index}`, remoteJid: groupId, participant: otherId, fromMe: false },
    messageTimestamp: now + 20 + index,
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, contextInfo: { stanzaId, participant: botId } } }
  })) })
  const [audioReply, ...others] = await harness.bridge.getPendingReplies({ scope: 'groups', after: now + 19 })
  assert.deepEqual([audioReply.id, audioReply.text, audioReply.mediaType], ['audio-reply-0', null, 'audio'])
  assert.deepEqual(others, [])

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlVQAAAAASUVORK5CYII='
  await harness.bridge.sendImage({
    chatId: groupId,
    imageBase64: png,
    caption: 'group image reply',
    idempotencyKey: 'dot-auto:valid-reply'
  })
  assert.equal(harness.bridge.getMessages({ chatId: groupId })
    .find((message) => message.id === 'valid-reply').autoReplySent, true)
  await assert.rejects(harness.bridge.sendImage({
    chatId: groupId,
    imageBase64: png,
    idempotencyKey: 'dot-auto:unknown-reply'
  }), /allowed group mention or reply/)

  ownerPresent = false
  await assert.rejects(harness.bridge.sendImage({
    chatId: groupId,
    imageBase64: png,
    idempotencyKey: 'dot-auto:valid-reply-2'
  }), /currently allowed/)
  await harness.bridge.sendImage({
    chatId: ownerId,
    imageBase64: png,
    caption: 'private image reply',
    idempotencyKey: 'dot-auto:owner-direct-image'
  })
  await assert.rejects(harness.bridge.sendImage({
    chatId: otherId,
    imageBase64: png,
    idempotencyKey: 'dot-auto:other-direct-image'
  }), /owner direct message/)
  assert.equal(harness.bridge.getMessages({ chatId: ownerId })
    .find((message) => message.id === 'owner-direct-image').autoReplySent, true)
  await harness.bridge.stop()
})

test('quotes the verified incoming text or media for every automatic reply type', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-auto-quotes-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const botId = '222222222222222@lid'
  const senderId = '333333333333333@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  const otherGroupId = '120363987654321000@g.us'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  const options = {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    groupMetadata: async (chatId) => ({
      id: chatId,
      participants: [{ id: ownerId }, { id: botPn, lid: botId }]
    })
  }
  const first = createHarness(dataDir, options)
  const received = []
  first.bridge.on('message', (message) => received.push(message))
  await first.bridge.start()
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const earlierBotMessageId = await first.bridge.sendText({
    chatId: groupId,
    text: 'earlier bot message',
    idempotencyKey: 'manual:earlier-bot-message'
  })
  const now = Math.floor(Date.now() / 1000)
  first.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'private-text', remoteJid: ownerId, fromMe: false },
        messageTimestamp: now,
        message: { conversation: 'private text' }
      },
      {
        key: { id: 'private-image', remoteJid: ownerId, fromMe: false },
        messageTimestamp: now + 1,
        message: { imageMessage: { mimetype: 'image/jpeg', fileName: 'photo.jpg', caption: 'private image' } }
      },
      {
        key: { id: 'group-video', remoteJid: groupId, participant: senderId, fromMe: false },
        messageTimestamp: now + 2,
        message: {
          videoMessage: {
            mimetype: 'video/mp4',
            caption: 'group video',
            contextInfo: { mentionedJid: [botId] }
          }
        }
      },
      {
        key: { id: 'group-document', remoteJid: groupId, participant: senderId, fromMe: false },
        messageTimestamp: now + 3,
        message: {
          documentMessage: {
            mimetype: 'text/plain',
            fileName: 'notes.txt',
            caption: 'group document',
            contextInfo: {
              stanzaId: earlierBotMessageId,
              participant: botId,
              quotedMessage: {
                extendedTextMessage: {
                  text: 'earlier bot message',
                  contextInfo: { stanzaId: 'older-message', participant: senderId }
                }
              }
            }
          }
        }
      }
    ]
  })
  await waitFor(() => received.length === 4)

  await assert.rejects(first.bridge.sendText({
    chatId: otherGroupId,
    text: 'forged cross-chat reply',
    idempotencyKey: 'dot-auto:private-text'
  }), /does not reference an incoming message in this chat/)
  assert.equal(first.sendCalls, 1)

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlVQAAAAASUVORK5CYII='
  const video = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  const requests = [
    ['private-text', () => first.bridge.sendText({
      chatId: ownerId,
      text: 'text reply',
      idempotencyKey: 'dot-auto:private-text'
    })],
    ['private-image', () => first.bridge.sendImage({
      chatId: ownerId,
      imageBase64: png,
      caption: 'image reply',
      idempotencyKey: 'dot-auto:private-image'
    })],
    ['group-video', () => first.bridge.sendMedia({
      chatId: groupId,
      kind: 'video',
      data: video,
      mimetype: 'video/mp4',
      fileName: 'reply.mp4',
      caption: 'video reply',
      idempotencyKey: 'dot-auto:group-video'
    })],
    ['group-document', () => first.bridge.sendMedia({
      chatId: groupId,
      kind: 'document',
      data: Buffer.from('reply document'),
      mimetype: 'text/plain',
      fileName: 'reply.txt',
      caption: 'document reply',
      idempotencyKey: 'dot-auto:group-document'
    })]
  ]
  const messageIds = []
  for (const [, send] of requests) messageIds.push(await send())

  assert.deepEqual(first.sentMessages.slice(1).map(({ options: sendOptions }) => sendOptions.quoted), [
    {
      key: { remoteJid: ownerId, id: 'private-text', fromMe: false },
      message: { conversation: 'private text' }
    },
    {
      key: { remoteJid: ownerId, id: 'private-image', fromMe: false },
      message: { imageMessage: { mimetype: 'image/jpeg', caption: 'private image' } }
    },
    {
      key: { remoteJid: groupId, id: 'group-video', fromMe: false, participant: senderId },
      message: { videoMessage: { mimetype: 'video/mp4', caption: 'group video' } }
    },
    {
      key: { remoteJid: groupId, id: 'group-document', fromMe: false, participant: senderId },
      message: { documentMessage: { mimetype: 'text/plain', caption: 'group document', fileName: 'notes.txt' } }
    }
  ])
  for (const [index, [sourceId]] of requests.entries()) {
    assert.equal(first.sentMessages[index + 1].options.messageId, messageIds[index])
    assert.equal(first.bridge.getMessages({
      chatId: index < 2 ? ownerId : groupId
    }).find((message) => message.id === messageIds[index]).quotedMessageId, sourceId)
  }
  await first.bridge.stop()

  const second = createHarness(dataDir, options)
  await second.bridge.start()
  second.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const restartedRequests = [
    () => second.bridge.sendText({ chatId: ownerId, text: 'text reply', idempotencyKey: 'dot-auto:private-text' }),
    () => second.bridge.sendImage({ chatId: ownerId, imageBase64: png, caption: 'image reply', idempotencyKey: 'dot-auto:private-image' }),
    () => second.bridge.sendMedia({
      chatId: groupId,
      kind: 'video',
      data: video,
      mimetype: 'video/mp4',
      fileName: 'reply.mp4',
      caption: 'video reply',
      idempotencyKey: 'dot-auto:group-video'
    }),
    () => second.bridge.sendMedia({
      chatId: groupId,
      kind: 'document',
      data: Buffer.from('reply document'),
      mimetype: 'text/plain',
      fileName: 'reply.txt',
      caption: 'document reply',
      idempotencyKey: 'dot-auto:group-document'
    })
  ]
  for (const [index, send] of restartedRequests.entries()) assert.equal(await send(), messageIds[index])
  assert.equal(second.sendCalls, 0)
  await second.bridge.stop()
})

test('enforces mention-only group writes, mention-all silence, and bounded group info', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-mention-only-group-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const ownerPn = '85255550000@s.whatsapp.net'
  const botId = '222222222222222@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const classId = '120363123456789012@g.us'
  const otherGroupId = '120363987654321000@g.us'
  const now = Date.now()
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true,
    mentionOnlyGroupIds: [classId]
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [{
      id: 'known-bot-class-message',
      chatId: classId,
      senderId: botPn,
      direction: 'outgoing',
      timestamp: now - 100,
      text: 'known bot message',
      mediaType: null,
      media: null
    }],
    chats: {},
    idempotency: {}
  }), { mode: 0o600 })

  let ownerPresent = true
  const harness = createHarness(dataDir, {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) {
          if (lid === ownerId) return ownerPn
          if (lid === botId) return botPn
          return undefined
        },
        async getLIDForPN(pn) {
          if (pn === ownerPn) return ownerId
          if (pn === botPn) return botId
          return undefined
        }
      }
    },
    groupMetadata: async (chatId) => ({
      id: chatId,
      subject: chatId === classId ? 'Class group' : 'Other group',
      desc: chatId === classId ? 'Class announcements and discussion' : null,
      announce: chatId === classId,
      participants: [
        ...(ownerPresent ? [{ id: ownerPn, lid: ownerId }] : []),
        { id: botPn, lid: botId }
      ]
    })
  })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlVQAAAAASUVORK5CYII='
  const video = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  await assert.rejects(harness.bridge.sendText({
    chatId: classId,
    text: 'unsolicited',
    idempotencyKey: 'class:normal-text'
  }), /automatic replies/)
  await assert.rejects(harness.bridge.sendImage({
    chatId: classId,
    imageBase64: png,
    idempotencyKey: 'class:normal-image'
  }), /automatic replies/)
  await assert.rejects(harness.bridge.sendMedia({
    chatId: classId,
    kind: 'video',
    data: video,
    mimetype: 'video/mp4',
    idempotencyKey: 'class:normal-video'
  }), /automatic replies/)

  const message = (id, chatId, contextInfo, text = `message ${id}`) => ({
    key: { id, remoteJid: chatId, participant: ownerId, fromMe: false },
    messageTimestamp: now + 10,
    message: { extendedTextMessage: { text, contextInfo } }
  })
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      message('class-direct-mention', classId, { mentionedJid: [botId], nonJidMentions: 0 }),
      message('class-quote-only', classId, {
        stanzaId: 'known-bot-class-message',
        participant: botId,
        quotedMessage: { conversation: 'known bot message' }
      }),
      message('class-mention-all', classId, { mentionedJid: [botId], nonJidMentions: 1 }),
      message('class-malformed-mention', classId, { mentionedJid: [botId], nonJidMentions: 2 }),
      message('class-text-everyone', classId, {}, '@everyone please read'),
      {
        key: { id: 'class-media-mention', remoteJid: classId, participant: ownerId, fromMe: false },
        messageTimestamp: now + 11,
        message: { imageMessage: { mimetype: 'image/jpeg', contextInfo: { mentionedJid: [botId] } } }
      },
      message('other-mention-all', otherGroupId, { mentionedJid: [botId], nonJidMentions: 1 })
    ]
  })
  await waitFor(() => received.length === 7)
  const byId = Object.fromEntries(received.map((item) => [item.id, item]))
  assert.deepEqual({
    mentionsBot: byId['class-direct-mention'].mentionsBot,
    mentionsAll: byId['class-direct-mention'].mentionsAll,
    repliesToBot: byId['class-direct-mention'].repliesToBot,
    replyAllowed: byId['class-direct-mention'].replyAllowed
  }, { mentionsBot: true, mentionsAll: false, repliesToBot: false, replyAllowed: true })
  assert.equal(byId['class-quote-only'].repliesToBot, true)
  assert.equal(byId['class-quote-only'].replyAllowed, false)
  assert.equal(byId['class-mention-all'].mentionsBot, true)
  assert.equal(byId['class-mention-all'].mentionsAll, true)
  assert.equal(byId['class-mention-all'].replyAllowed, false)
  assert.equal(byId['class-malformed-mention'].mentionsAll, false)
  assert.equal(byId['class-malformed-mention'].replyAllowed, false)
  assert.equal(byId['class-text-everyone'].replyAllowed, false)
  assert.equal(byId['other-mention-all'].replyAllowed, false)
  assert.deepEqual((await harness.bridge.getPendingReplies({
    scope: 'groups',
    after: now - 1000
  })).map((item) => item.id).sort(), ['class-direct-mention', 'class-media-mention'])

  await harness.bridge.sendText({
    chatId: classId,
    text: 'verified reply',
    idempotencyKey: 'dot-auto:class-direct-mention'
  })
  await harness.bridge.sendMedia({
    chatId: classId,
    kind: 'video',
    data: video,
    mimetype: 'video/mp4',
    caption: 'verified media reply',
    idempotencyKey: 'dot-auto:class-media-mention'
  })
  await assert.rejects(harness.bridge.sendText({
    chatId: classId,
    text: 'quote alone',
    idempotencyKey: 'dot-auto:class-quote-only'
  }), /allowed group mention or reply/)
  await assert.rejects(harness.bridge.sendText({
    chatId: classId,
    text: 'mention all',
    idempotencyKey: 'dot-auto:class-mention-all'
  }), /allowed group mention or reply/)
  await assert.rejects(harness.bridge.sendText({
    chatId: otherGroupId,
    text: 'mention all',
    idempotencyKey: 'dot-auto:other-mention-all'
  }), /allowed group mention or reply/)

  assert.deepEqual(await harness.bridge.getGroupInfo({ chatId: classId }), {
    chatId: classId,
    subject: 'Class group',
    description: 'Class announcements and discussion',
    announcementOnly: true,
    ownerPresent: true,
    botPresent: true
  })
  ownerPresent = false
  await assert.rejects(harness.bridge.getGroupInfo({ chatId: classId }), /not allowed/)
  await harness.bridge.stop()
})

test('recomputes rules-only permissions from trusted message metadata', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-permission-metadata-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const otherId = '222222222222222@lid'
  const groupId = '120363123456789012@g.us'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'access-policy.json'), JSON.stringify({
    version: 1,
    userLevels: { [otherId]: 'L2' },
    roomLevels: { [groupId]: 'L4' }
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [
      {
        id: 'owner-stored',
        chatId: ownerId,
        senderId: ownerId,
        direction: 'incoming',
        fromMe: false,
        senderRole: 'untrusted',
        permission: { actorIsOwner: false, actorLevel: 'L5', privateDataAllowed: false },
        timestamp: Date.now(),
        text: 'owner',
        mediaType: null,
        media: null
      },
      {
        id: 'forged-from-me',
        chatId: ownerId,
        senderId: ownerId,
        direction: 'incoming',
        fromMe: true,
        senderRole: 'owner',
        permission: { actorIsOwner: true, actorLevel: 'L1', privateDataAllowed: true },
        timestamp: Date.now() - 1,
        text: 'forged',
        mediaType: null,
        media: null
      },
      {
        id: 'outgoing-owner-chat',
        chatId: ownerId,
        senderId: ownerId,
        direction: 'outgoing',
        fromMe: false,
        senderRole: 'owner',
        permission: { actorIsOwner: true, actorLevel: 'L1', managePermissionsAllowed: true },
        timestamp: Date.now() - 2,
        text: 'outgoing',
        mediaType: null,
        media: null
      },
      {
        id: 'wrong-private-chat',
        chatId: otherId,
        senderId: ownerId,
        direction: 'incoming',
        fromMe: false,
        senderRole: 'owner',
        permission: { actorIsOwner: true, actorLevel: 'L1', privateDataAllowed: true },
        timestamp: Date.now() - 3,
        text: 'wrong private chat',
        mediaType: null,
        media: null
      }
    ],
    chats: {},
    idempotency: {}
  }), { mode: 0o600 })

  const harness = createHarness(dataDir, {
    groupMetadata: async (chatId) => ({
      id: chatId,
      participants: [{ id: ownerId }, { id: '85255551234@s.whatsapp.net' }]
    })
  })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.deepEqual(harness.bridge.getStatus().permissions, {
    ...defaultPermissionSummary,
    valid: true
  })

  const stored = Object.fromEntries(harness.bridge.getMessages({ chatId: ownerId })
    .map((message) => [message.id, message]))
  assert.equal(stored['owner-stored'].senderRole, 'owner')
  assert.equal(stored['owner-stored'].permission.actorIsOwner, true)
  assert.equal(stored['owner-stored'].permission.actorLevel, 'L1')
  assert.equal(stored['owner-stored'].permission.privateDataAllowed, true)
  assert.equal(stored['owner-stored'].permission.managePermissionsAllowed, true)
  for (const id of ['forged-from-me', 'outgoing-owner-chat']) {
    assert.equal(stored[id].senderRole, 'untrusted')
    assert.equal(stored[id].permission.actorIsOwner, false)
    assert.equal(stored[id].permission.actorLevel, 'L5')
    assert.equal(stored[id].permission.privateDataAllowed, false)
    assert.equal(stored[id].permission.managePermissionsAllowed, false)
  }
  const wrongPrivateChat = harness.bridge.getMessages({ chatId: otherId })
    .find((message) => message.id === 'wrong-private-chat')
  assert.equal(wrongPrivateChat.senderRole, 'untrusted')
  assert.equal(wrongPrivateChat.permission.actorIsOwner, false)
  assert.equal(wrongPrivateChat.permission.actorLevel, 'L5')
  assert.equal(wrongPrivateChat.permission.effectiveLevel, 'L5')
  assert.equal(wrongPrivateChat.permission.privateDataAllowed, false)
  assert.equal(wrongPrivateChat.permission.managePermissionsAllowed, false)

  const now = Math.floor(Date.now() / 1000)
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'configured-direct', remoteJid: otherId, fromMe: false },
        messageTimestamp: now,
        permission: { actorLevel: 'L1', privateDataAllowed: true },
        message: { conversation: 'configured' }
      },
      {
        key: { id: 'owner-group-permission', remoteJid: groupId, participant: ownerId, fromMe: false },
        messageTimestamp: now + 1,
        senderRole: 'owner',
        permission: { effectiveLevel: 'L1', privateDataAllowed: true },
        message: { conversation: 'group owner' }
      }
    ]
  })
  await waitFor(() => received.length === 2)
  const configured = received.find((message) => message.id === 'configured-direct')
  assert.equal(configured.permission.actorLevel, 'L2')
  assert.equal(configured.permission.effectiveLevel, 'L2')
  assert.equal(configured.permission.privateDataAllowed, false)
  assert.equal(configured.permission.managePermissionsAllowed, false)
  const ownerGroup = received.find((message) => message.id === 'owner-group-permission')
  assert.equal(ownerGroup.senderRole, 'untrusted')
  assert.equal(ownerGroup.permission.actorIsOwner, true)
  assert.equal(ownerGroup.permission.actorLevel, 'L1')
  assert.equal(ownerGroup.permission.roomLevel, 'L4')
  assert.equal(ownerGroup.permission.effectiveLevel, 'L4')
  assert.equal(ownerGroup.permission.privateDataAllowed, false)
  assert.equal(ownerGroup.permission.managePermissionsAllowed, false)
  await harness.bridge.stop()
})

test('fails closed for invalid access policy while preserving verified owner identity', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-permission-invalid-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const otherId = '222222222222222@lid'
  const groupId = '120363123456789012@g.us'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'access-policy.json'), JSON.stringify({
    version: 1,
    userLevels: { [otherId]: 'L1' }
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [
      {
        id: 'invalid-owner', chatId: ownerId, senderId: ownerId, direction: 'incoming', fromMe: false,
        timestamp: Date.now(), text: 'owner', mediaType: null, media: null
      },
      {
        id: 'invalid-group', chatId: groupId, senderId: otherId, direction: 'incoming', fromMe: false,
        timestamp: Date.now(), text: 'group', mediaType: null, media: null,
        _mentionedJids: ['85255551234@s.whatsapp.net']
      }
    ],
    chats: {},
    idempotency: {}
  }), { mode: 0o600 })
  const harness = createHarness(dataDir)
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.equal(harness.bridge.getStatus().permissions.valid, false)
  const owner = harness.bridge.getMessages({ chatId: ownerId })[0]
  assert.equal(owner.permission.actorIsOwner, true)
  assert.equal(owner.permission.actorLevel, 'L1')
  assert.equal(owner.permission.effectiveLevel, 'L5')
  assert.equal(owner.permission.privateDataAllowed, false)
  assert.equal(owner.permission.managePermissionsAllowed, false)
  assert.deepEqual(await harness.bridge.getPendingReplies({ scope: 'groups', after: 1 }), [])
  await assert.rejects(harness.bridge.sendText({
    chatId: groupId,
    text: 'blocked',
    idempotencyKey: 'dot-auto:invalid-group'
  }), /access policy is invalid/)
  await assert.rejects(harness.bridge.sendText({
    chatId: ownerId,
    text: 'blocked private',
    idempotencyKey: 'dot-auto:invalid-owner'
  }), /access policy is invalid/)
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: 'invalid-live-owner', remoteJid: ownerId, fromMe: false },
      messageTimestamp: Date.now(),
      message: { conversation: 'must not emit' }
    }]
  })
  await waitFor(() => harness.bridge.getMessages({ chatId: ownerId })
    .some((message) => message.id === 'invalid-live-owner'))
  assert.deepEqual(received, [])
  assert.equal(harness.sendCalls, 0)
  await harness.bridge.stop()
})

test('enforces group reply cutoff for pending and sends without affecting private replies', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-group-cutoff-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const senderId = '222222222222222@lid'
  const botId = '333333333333333@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  const now = Date.now()
  const cutoff = now - 1000
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'access-policy.json'), JSON.stringify({
    version: 1,
    groupRepliesAfter: cutoff
  }), { mode: 0o600 })
  const oldSentText = 'already sent'
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [
      {
        id: 'old-group', chatId: groupId, senderId, direction: 'incoming', fromMe: false,
        timestamp: cutoff - 1, text: 'old', mediaType: null, media: null, _mentionedJids: [botId]
      },
      {
        id: 'old-group-sent', chatId: groupId, senderId, direction: 'incoming', fromMe: false,
        timestamp: cutoff, text: 'old sent', mediaType: null, media: null, _mentionedJids: [botId]
      },
      {
        id: 'new-group', chatId: groupId, senderId, direction: 'incoming', fromMe: false,
        timestamp: cutoff + 1, text: 'new', mediaType: null, media: null, _mentionedJids: [botId]
      },
      {
        id: 'old-private', chatId: ownerId, senderId: ownerId, direction: 'incoming', fromMe: false,
        timestamp: cutoff - 10, text: 'private', mediaType: null, media: null
      }
    ],
    chats: {},
    idempotency: {
      'dot-auto:old-group-sent': {
        key: 'dot-auto:old-group-sent',
        chatId: groupId,
        requestType: 'text',
        textHash: createHash('sha256').update(oldSentText).digest('hex'),
        messageId: 'SENT-OLD',
        status: 'sent',
        createdAt: now
      }
    }
  }), { mode: 0o600 })
  const harness = createHarness(dataDir, {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    groupMetadata: async (chatId) => ({
      id: chatId,
      participants: [{ id: ownerId }, { id: botPn, lid: botId }]
    })
  })
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.equal(harness.bridge.getStatus().permissions.groupRepliesAfter, cutoff)
  assert.deepEqual((await harness.bridge.getPendingReplies({
    scope: 'groups',
    after: cutoff - 1000
  })).map((message) => message.id), ['new-group'])
  await assert.rejects(harness.bridge.sendText({
    chatId: groupId,
    text: 'blocked old',
    idempotencyKey: 'dot-auto:old-group'
  }), /predates the group reply cutoff/)
  await assert.rejects(harness.bridge.sendText({
    chatId: groupId,
    text: `${oldSentText} changed`,
    idempotencyKey: 'dot-auto:old-group-sent'
  }), /different request/)
  assert.equal(await harness.bridge.sendText({
    chatId: groupId,
    text: oldSentText,
    idempotencyKey: 'dot-auto:old-group-sent'
  }), 'SENT-OLD')
  assert.equal(harness.sendCalls, 0)
  await harness.bridge.sendText({
    chatId: groupId,
    text: 'new reply',
    idempotencyKey: 'dot-auto:new-group'
  })
  await harness.bridge.sendText({
    chatId: ownerId,
    text: 'private reply',
    idempotencyKey: 'dot-auto:old-private'
  })
  assert.equal(harness.sendCalls, 2)
  await harness.bridge.stop()
})

test('manages console users and groups with owner protection, revisions, and durable readback', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-console-domain-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const userId = '85255550000@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true,
    mentionOnlyGroupIds: [groupId]
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [],
    chats: {
      [groupId]: { id: groupId, name: 'Project group', updatedAt: Date.now(), lastMessage: null }
    },
    idempotency: {}
  }), { mode: 0o600 })

  const first = createHarness(dataDir)
  await first.bridge.start()
  first.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const initial = first.bridge.getConsoleState()
  assert.deepEqual(initial.channels, {
    whatsapp: {
      status: 'connected',
      paired: true,
      account: { id: '85255551234@s.whatsapp.net', name: 'Dot' },
      autoReplyEnabled: true,
      ownerGroupsAllowed: true,
      mentionOnlyGroupIds: [groupId]
    },
    instagram: { status: 'not_configured', available: false }
  })
  assert.deepEqual(initial.permissions, { valid: true, defaultLevel: 'L5', mode: 'rules_only' })
  assert.deepEqual(initial.users, [{
    id: ownerId,
    displayName: ownerId,
    whatsappId: ownerId,
    instagramUsername: null,
    isOwner: true,
    level: 'L1',
    identityState: 'owner_configured'
  }])
  assert.deepEqual(initial.groups, [{ id: groupId, name: 'Project group', level: 'L5', mentionOnly: true }])
  assert.match(initial.revision, /^[a-f0-9]{64}$/)

  await assert.rejects(first.bridge.updateConsoleSettings({
    revision: initial.revision,
    action: 'save-user',
    user: { displayName: 'Owner alias', whatsappId: ownerId, level: 'L2' }
  }), (error) => error.status === 403)
  await assert.rejects(first.bridge.updateConsoleSettings({
    revision: initial.revision,
    action: 'delete-user',
    userId: ownerId
  }), (error) => error.status === 403)
  await assert.rejects(first.bridge.updateConsoleSettings({
    revision: initial.revision,
    action: 'save-user',
    user: { displayName: 'Fake owner', whatsappId: '+85255550000', level: 'L1' }
  }), (error) => error.status === 400)

  const withUser = await first.bridge.updateConsoleSettings({
    revision: initial.revision,
    action: 'save-user',
    user: {
      displayName: 'Alice',
      whatsappId: '+85255550000',
      instagramUsername: 'alice.pending',
      level: 'L2'
    }
  })
  assert.deepEqual(withUser.users.find((item) => item.id === userId), {
    id: userId,
    displayName: 'Alice',
    whatsappId: userId,
    instagramUsername: 'alice.pending',
    isOwner: false,
    level: 'L2',
    identityState: 'configured'
  })
  await assert.rejects(first.bridge.updateConsoleSettings({
    revision: withUser.revision,
    action: 'save-user',
    user: {
      id: userId,
      displayName: 'Alice',
      whatsappId: '85255550001',
      level: 'L3'
    }
  }), (error) => error.status === 409)

  const sharedRevision = withUser.revision
  const [groupUpdate, conflictingUpdate] = await Promise.allSettled([
    first.bridge.updateConsoleSettings({
      revision: sharedRevision,
      action: 'save-group',
      chatId: groupId,
      level: 'L3'
    }),
    first.bridge.updateConsoleSettings({
      revision: sharedRevision,
      action: 'set-replies',
      enabled: false
    })
  ])
  assert.equal(groupUpdate.status, 'fulfilled')
  assert.equal(conflictingUpdate.status, 'rejected')
  assert.equal(conflictingUpdate.reason.status, 409)
  assert.equal(groupUpdate.value.groups[0].level, 'L3')
  assert.equal(groupUpdate.value.groups[0].mentionOnly, true)
  assert.equal(groupUpdate.value.channels.whatsapp.autoReplyEnabled, true)
  assert.equal((await stat(join(dataDir, 'access-policy.json'))).mode & 0o777, 0o600)
  const policyDocument = JSON.parse(await readFile(join(dataDir, 'access-policy.json'), 'utf8'))
  assert.equal(policyDocument.userLevels[userId], 'L2')
  assert.equal(policyDocument.userProfiles[userId].displayName, 'Alice')
  assert.equal(policyDocument.roomLevels[groupId], 'L3')
  assert.equal(Object.hasOwn(policyDocument, 'mentionOnlyGroupIds'), false)
  await first.bridge.stop()

  const second = createHarness(dataDir)
  const received = []
  second.bridge.on('message', (message) => received.push(message))
  await second.bridge.start()
  second.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const restored = second.bridge.getConsoleState()
  assert.equal(restored.users.find((item) => item.id === userId).displayName, 'Alice')
  assert.equal(restored.users.find((item) => item.id === userId).level, 'L2')
  assert.equal(restored.groups.find((item) => item.id === groupId).level, 'L3')
  second.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { id: 'profile-not-authority', remoteJid: userId, fromMe: false },
      pushName: 'Owner',
      messageTimestamp: Date.now(),
      message: { conversation: 'profile text is not authority' }
    }]
  })
  await waitFor(() => received.length === 1)
  assert.equal(received[0].permission.actorLevel, 'L2')
  assert.equal(received[0].permission.actorIsOwner, false)
  assert.equal(received[0].permission.privateDataAllowed, false)
  assert.equal(received[0].permission.managePermissionsAllowed, false)
  const updated = await second.bridge.updateConsoleSettings({
    revision: restored.revision,
    action: 'save-user',
    user: {
      id: userId,
      displayName: 'Alice Updated',
      whatsappId: '+85255550000',
      instagramUsername: null,
      level: 'L4'
    }
  })
  assert.deepEqual(updated.users.find((item) => item.id === userId), {
    id: userId,
    displayName: 'Alice Updated',
    whatsappId: userId,
    instagramUsername: null,
    isOwner: false,
    level: 'L4',
    identityState: 'configured'
  })
  const deleted = await second.bridge.updateConsoleSettings({
    revision: updated.revision,
    action: 'delete-user',
    userId
  })
  assert.equal(deleted.users.some((item) => item.id === userId), false)
  assert.equal(deleted.users.some((item) => item.id === ownerId), true)
  await second.bridge.stop()
})

test('rejects console mutation when the policy is invalid or no owner can be synthesized', async (t) => {
  const invalidDir = await mkdtemp(join(tmpdir(), 'baileys-console-invalid-'))
  t.after(() => rm(invalidDir, { recursive: true, force: true }))
  await writeFile(join(invalidDir, 'access-policy.json'), JSON.stringify({
    version: 1,
    unknown: true
  }), { mode: 0o600 })
  const invalid = createHarness(invalidDir)
  await invalid.bridge.start()
  assert.equal(invalid.bridge.getConsoleState().permissions.valid, false)
  await assert.rejects(invalid.bridge.updateConsoleSettings({
    revision: invalid.bridge.getConsoleState().revision,
    action: 'set-replies',
    enabled: false
  }), (error) => error.status === 409)
  await invalid.bridge.stop()

  const noOwnerDir = await mkdtemp(join(tmpdir(), 'baileys-console-no-owner-'))
  t.after(() => rm(noOwnerDir, { recursive: true, force: true }))
  const noOwner = createHarness(noOwnerDir)
  await noOwner.bridge.start()
  const state = noOwner.bridge.getConsoleState()
  assert.deepEqual(state.users, [])
  await assert.rejects(noOwner.bridge.updateConsoleSettings({
    revision: state.revision,
    action: 'save-user',
    user: { displayName: 'Cannot become owner', whatsappId: '85255550000', level: 'L1' }
  }), (error) => error.status === 400)
  assert.deepEqual(noOwner.bridge.getConsoleState().users, [])
  await noOwner.bridge.stop()
})

test('pauses automatic events and sends, then resumes without replaying old messages', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-console-replies-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const senderId = '222222222222222@lid'
  const botId = '333333333333333@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  const harness = createHarness(dataDir, {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    groupMetadata: async (chatId) => ({
      id: chatId,
      participants: [{ id: ownerId }, { id: botPn, lid: botId }]
    })
  })
  const received = []
  harness.bridge.on('message', (message) => received.push(message))
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const incoming = (id, chatId, timestamp) => ({
    key: {
      id,
      remoteJid: chatId,
      fromMe: false,
      ...(chatId === groupId ? { participant: senderId } : {})
    },
    messageTimestamp: timestamp,
    message: chatId === groupId
      ? { extendedTextMessage: { text: id, contextInfo: { mentionedJid: [botId] } } }
      : { conversation: id }
  })
  const initialTimestamp = Date.now()
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      incoming('initial-private', ownerId, initialTimestamp),
      incoming('initial-group', groupId, initialTimestamp + 1)
    ]
  })
  await waitFor(() => received.length === 2)

  const paused = await harness.bridge.updateConsoleSettings({
    revision: harness.bridge.getConsoleState().revision,
    action: 'set-replies',
    enabled: false
  })
  assert.equal(paused.channels.whatsapp.autoReplyEnabled, false)
  const pausedTimestamp = Date.now()
  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      incoming('paused-private', ownerId, pausedTimestamp),
      incoming('paused-group', groupId, pausedTimestamp + 1)
    ]
  })
  await waitFor(() => harness.bridge.getMessages({ chatId: ownerId }).some((message) => message.id === 'paused-private'))
  await waitFor(() => harness.bridge.getMessages({ chatId: groupId }).some((message) => message.id === 'paused-group'))
  assert.equal(received.length, 2)
  assert.deepEqual(await harness.bridge.getPendingReplies({ scope: 'groups', after: 1 }), [])

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlVQAAAAASUVORK5CYII='
  const video = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  await assert.rejects(harness.bridge.sendText({
    chatId: ownerId, text: 'paused', idempotencyKey: 'dot-auto:paused-private'
  }), /paused/)
  await assert.rejects(harness.bridge.sendImage({
    chatId: ownerId, imageBase64: png, idempotencyKey: 'dot-auto:paused-private'
  }), /paused/)
  await assert.rejects(harness.bridge.sendMedia({
    chatId: ownerId,
    kind: 'video',
    data: video,
    mimetype: 'video/mp4',
    idempotencyKey: 'dot-auto:paused-private'
  }), /paused/)
  await assert.rejects(harness.bridge.sendMedia({
    chatId: ownerId,
    kind: 'document',
    data: Buffer.from('document'),
    mimetype: 'text/plain',
    fileName: 'document.txt',
    idempotencyKey: 'dot-auto:paused-private'
  }), /paused/)
  await assert.rejects(harness.bridge.sendText({
    chatId: groupId, text: 'paused', idempotencyKey: 'dot-auto:paused-group'
  }), /paused/)
  assert.equal(harness.sendCalls, 0)
  await harness.bridge.sendText({ chatId: ownerId, text: 'manual', idempotencyKey: 'manual:paused' })
  assert.equal(harness.sendCalls, 1)

  const resumed = await harness.bridge.updateConsoleSettings({
    revision: paused.revision,
    action: 'set-replies',
    enabled: true
  })
  assert.equal(resumed.channels.whatsapp.autoReplyEnabled, true)
  const cutoff = harness.bridge.getStatus().permissions.groupRepliesAfter
  assert.ok(Number.isSafeInteger(cutoff) && cutoff >= pausedTimestamp)
  await assert.rejects(harness.bridge.sendText({
    chatId: ownerId, text: 'old private', idempotencyKey: 'dot-auto:paused-private'
  }), /private reply cutoff/)
  await assert.rejects(harness.bridge.sendText({
    chatId: groupId, text: 'old group', idempotencyKey: 'dot-auto:paused-group'
  }), /group reply cutoff/)

  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      incoming('late-old-private', ownerId, cutoff - 1),
      incoming('late-old-group', groupId, cutoff - 1)
    ]
  })
  await waitFor(() => harness.bridge.getMessages({ chatId: ownerId }).some((message) => message.id === 'late-old-private'))
  await waitFor(() => harness.bridge.getMessages({ chatId: groupId }).some((message) => message.id === 'late-old-group'))
  assert.equal(received.length, 2)

  harness.sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      incoming('new-private', ownerId, cutoff + 1),
      incoming('new-group', groupId, cutoff + 2)
    ]
  })
  await waitFor(() => received.length === 4)
  assert.deepEqual((await harness.bridge.getPendingReplies({ scope: 'groups', after: 1 }))
    .map((message) => message.id), ['new-group'])
  const privateReceipt = await harness.bridge.sendText({
    chatId: ownerId, text: 'new private', idempotencyKey: 'dot-auto:new-private'
  })
  await harness.bridge.sendText({
    chatId: groupId, text: 'new group', idempotencyKey: 'dot-auto:new-group'
  })
  assert.equal(harness.sendCalls, 3)

  await harness.bridge.updateConsoleSettings({
    revision: resumed.revision,
    action: 'set-replies',
    enabled: false
  })
  assert.equal(await harness.bridge.sendText({
    chatId: ownerId, text: 'new private', idempotencyKey: 'dot-auto:new-private'
  }), privateReceipt)
  assert.equal(harness.sendCalls, 3)
  await harness.bridge.stop()
})

test('rechecks pause synchronously after an in-flight store persist for every send path', async (t) => {
  const ownerId = '111111111111111@lid'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlVQAAAAASUVORK5CYII='
  const video = Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  const cases = [
    ['text', (bridge, sourceId) => bridge.sendText({
      chatId: ownerId, text: 'reply', idempotencyKey: `dot-auto:${sourceId}`
    })],
    ['image', (bridge, sourceId) => bridge.sendImage({
      chatId: ownerId, imageBase64: png, idempotencyKey: `dot-auto:${sourceId}`
    })],
    ['media', (bridge, sourceId) => bridge.sendMedia({
      chatId: ownerId,
      kind: 'video',
      data: video,
      mimetype: 'video/mp4',
      idempotencyKey: `dot-auto:${sourceId}`
    })]
  ]

  for (const [name, send] of cases) {
    const dataDir = await mkdtemp(join(tmpdir(), `baileys-console-race-${name}-`))
    t.after(() => rm(dataDir, { recursive: true, force: true }))
    await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
      version: 1,
      ownerIds: [ownerId]
    }), { mode: 0o600 })
    const harness = createHarness(dataDir)
    await harness.bridge.start()
    harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
    const sourceId = `race-${name}`
    harness.sockets[0].ev.emit('messages.upsert', {
      type: 'notify',
      messages: [{
        key: { id: sourceId, remoteJid: ownerId, fromMe: false },
        messageTimestamp: Date.now(),
        message: { conversation: `source ${name}` }
      }]
    })
    await waitFor(() => harness.bridge.getMessages({ chatId: ownerId })
      .some((message) => message.id === sourceId))

    let enterPersist
    let releasePersist
    const persistEntered = new Promise((resolve) => { enterPersist = resolve })
    const persistReleased = new Promise((resolve) => { releasePersist = resolve })
    const originalPersist = harness.bridge.store.persist.bind(harness.bridge.store)
    harness.bridge.store.persist = async (...args) => {
      enterPersist()
      await persistReleased
      return originalPersist(...args)
    }
    const rejectedSend = assert.rejects(send(harness.bridge, sourceId), /paused/)
    await persistEntered
    await harness.bridge.updateConsoleSettings({
      revision: harness.bridge.getConsoleState().revision,
      action: 'set-replies',
      enabled: false
    })
    releasePersist()
    await rejectedSend
    assert.equal(harness.sendCalls, 0)
    await harness.bridge.stop()
  }
})

test('rechecks pause after asynchronous group metadata before returning pending replies', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-console-pending-race-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const ownerId = '111111111111111@lid'
  const senderId = '222222222222222@lid'
  const botId = '333333333333333@lid'
  const botPn = '85255551234@s.whatsapp.net'
  const groupId = '120363123456789012@g.us'
  const now = Date.now()
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1,
    ownerIds: [ownerId],
    allowOwnerGroups: true
  }), { mode: 0o600 })
  await writeFile(join(dataDir, 'store.json'), JSON.stringify({
    version: 1,
    messages: [{
      id: 'pending-race',
      chatId: groupId,
      senderId,
      direction: 'incoming',
      fromMe: false,
      timestamp: now,
      text: 'pending race',
      mediaType: null,
      media: null,
      _mentionedJids: [botId]
    }],
    chats: {},
    idempotency: {}
  }), { mode: 0o600 })
  let enterMetadata
  let releaseMetadata
  const metadataEntered = new Promise((resolve) => { enterMetadata = resolve })
  const metadataReleased = new Promise((resolve) => { releaseMetadata = resolve })
  const harness = createHarness(dataDir, {
    socketUser: { id: botPn, lid: botId, name: 'Dot' },
    groupMetadata: async (chatId) => {
      enterMetadata()
      await metadataReleased
      return { id: chatId, participants: [{ id: ownerId }, { id: botPn, lid: botId }] }
    }
  })
  await harness.bridge.start()
  harness.sockets[0].ev.emit('connection.update', { connection: 'open' })
  const pending = harness.bridge.getPendingReplies({ scope: 'groups', after: now - 1 })
  await metadataEntered
  await harness.bridge.updateConsoleSettings({
    revision: harness.bridge.getConsoleState().revision,
    action: 'set-replies',
    enabled: false
  })
  releaseMetadata()
  assert.deepEqual(await pending, [])
  await harness.bridge.stop()
})

test('redelivers an incoming message exactly once after a store write fails', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-redelivery-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const { bridge } = createHarness(dataDir)
  await bridge.start()
  const chatId = '123456789@lid'
  const upsert = { type: 'notify', messages: [{
    key: { remoteJid: chatId, id: 'retry', fromMe: false },
    message: { conversation: 'hello' }
  }] }
  const emitted = []
  bridge.on('message', (message) => emitted.push(message.id))
  const file = bridge.store.file
  bridge.store.file = join(dataDir, 'missing', 'store.json')
  await assert.rejects(bridge._onMessages(upsert), { code: 'ENOENT' })
  assert.deepEqual(bridge.getMessages({ chatId }), [])
  assert.deepEqual(emitted, [])
  bridge.store.file = file
  await Promise.all([bridge._onMessages(upsert), bridge._onMessages(upsert)])
  assert.deepEqual(emitted, ['retry'])
  assert.deepEqual(JSON.parse(await readFile(file)).messages.map((message) => message.id), ['retry'])
  await bridge.stop()
})

test('reuses the receipt when saving a confirmed send fails', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-send-receipt-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const harness = createHarness(dataDir)
  const { bridge } = harness
  await bridge.start()
  const socket = harness.sockets[0]
  socket.ev.emit('connection.update', { connection: 'open' })
  const request = { chatId: '123456789@lid', text: 'hello', idempotencyKey: 'saved-receipt' }
  const file = bridge.store.file
  const sendMessage = socket.sendMessage.bind(socket)
  socket.sendMessage = async (...args) => {
    const result = await sendMessage(...args)
    bridge.store.file = join(dataDir, 'missing', 'store.json')
    return result
  }
  await assert.rejects(bridge.sendText(request), { code: 'ENOENT' })
  bridge.store.file = file
  assert.equal(await bridge.sendText(request), harness.sentMessages[0].options.messageId)
  assert.equal(harness.sendCalls, 1)
  await bridge.stop()
})

test('persists a send reservation before retrying after storage and transport failures', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-send-retry-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const first = createHarness(dataDir)
  await first.bridge.start()
  const socket = first.sockets[0]
  socket.ev.emit('connection.update', { connection: 'open' })
  const request = { chatId: '123456789@lid', text: 'hello', idempotencyKey: 'persist-before-send' }
  const file = first.bridge.store.file
  first.bridge.store.file = join(dataDir, 'missing', 'store.json')
  await assert.rejects(first.bridge.sendText(request), { code: 'ENOENT' })
  assert.equal(first.sendCalls, 0)
  first.bridge.store.file = file

  let attemptedId
  socket.sendMessage = async (_chatId, _content, options) => {
    attemptedId = options.messageId
    const { idempotency } = JSON.parse(await readFile(file))
    assert.equal(idempotency[request.idempotencyKey].messageId, attemptedId)
    throw new Error('delivery not acknowledged')
  }
  await assert.rejects(first.bridge.sendText(request), /delivery not acknowledged/)
  await first.bridge.stop()

  const restarted = createHarness(dataDir)
  await restarted.bridge.start()
  restarted.sockets[0].ev.emit('connection.update', { connection: 'open' })
  assert.equal(await restarted.bridge.sendText(request), attemptedId)
  assert.equal(restarted.sentMessages[0].options.messageId, attemptedId)
  await restarted.bridge.stop()
})

test('paginates by message ID across a tie and preserves exclusive timestamp cursors', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-page-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const { bridge } = createHarness(dataDir)
  await bridge.start()
  const chatId = '123456789@lid'
  const now = Math.floor(Date.now() / 1000)
  const incoming = (id, messageTimestamp) => ({
    key: { remoteJid: chatId, id, fromMe: false }, message: { conversation: id }, messageTimestamp
  })
  await bridge._onMessages({ type: 'notify', messages: [
    incoming('older', now - 1), incoming('first', now), incoming('second', now)
  ] })
  const page = (before) => bridge.getMessages({ chatId, limit: 1, before }).map((message) => message.id)
  assert.deepEqual(page(), ['second'])
  await bridge._onMessages({ type: 'notify', messages: [incoming('first', now)] })
  assert.deepEqual(page('second'), ['first'])
  assert.deepEqual(page('first'), ['older'])
  assert.deepEqual(page(String(now)), ['older'])
  await bridge.stop()
})

test('keeps the group subject when a participant sends a message', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-group-name-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const { bridge } = createHarness(dataDir)
  await bridge.start()
  const chatId = '123456789@g.us'
  await bridge._onChats([{ id: chatId, name: 'Project A' }])
  await bridge._onMessages({ type: 'notify', messages: [{
    key: { remoteJid: chatId, participant: '123456789@lid', id: 'group-incoming', fromMe: false },
    pushName: 'Alice', message: { conversation: 'hello' }
  }] })
  assert.equal(bridge.getMessages({ chatId })[0].pushName, 'Alice')
  assert.equal(bridge.listChats()[0].name, 'Project A')
  assert.equal(bridge.getConsoleState().groups[0].name, 'Project A')
  await bridge.stop()
})

test('expires media at the retention deadline while idle and during restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'baileys-idle-retention-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const now = Date.now()
  const retention = 7 * 24 * 60 * 60 * 1000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const chatId = '123456789@lid'
  await writeFile(join(dataDir, 'owner-identities.json'), JSON.stringify({
    version: 1, ownerIds: [chatId]
  }), { mode: 0o600 })
  const { bridge, downloadCalls } = createHarness(dataDir)
  await bridge.start()
  const incoming = (id, messageTimestamp) => ({
    key: { remoteJid: chatId, id, fromMe: false }, messageTimestamp,
    message: { imageMessage: { mediaKey: Buffer.alloc(32), directPath: '/photo', mimetype: 'image/png' } }
  })
  await bridge._onMessages({ type: 'notify', messages: [
    incoming('idle', now - 1000), incoming('offline', now)
  ] })
  const stored = async () => JSON.parse(await readFile(join(dataDir, 'store.json')))
  assert.equal(Object.keys((await stored()).mediaDownloads).length, 2)

  t.mock.timers.setTime(now + retention - 1000)
  await assert.rejects(bridge.getMedia({ chatId, messageId: 'idle' }), /unavailable/)
  assert.equal(downloadCalls.length, 0)
  t.mock.timers.tick(0)
  await bridge.mutationQueue
  const afterCleanup = await stored()
  assert.equal(Object.keys(afterCleanup.mediaDownloads).length, 1)
  assert.deepEqual(afterCleanup.messages.map((message) => message.id), ['offline'])
  await bridge.stop()

  t.mock.timers.tick(1000)
  assert.equal(Object.keys((await stored()).mediaDownloads).length, 1)
  const restarted = createHarness(dataDir).bridge
  await restarted.start()
  assert.deepEqual((await stored()).mediaDownloads, {})
  await assert.rejects(restarted.getMedia({ chatId, messageId: 'offline' }), /unavailable/)
  await restarted.stop()
})

test('owner-only mode restricts manual sends and live events to the verified direct chat', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dot-owner-only-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const owner = '123456789@lid'
  const other = '987654321@lid'
  await writeFile(join(dir, 'owner-identities.json'), JSON.stringify({
    version: 1, ownerIds: [owner], allowOwnerGroups: false, mentionOnlyGroupIds: []
  }), { mode: 0o600 })
  const { bridge, sockets, sentMessages } = createHarness(dir, { options: { ownerOnly: true } })
  t.after(() => bridge.stop())
  const events = []
  bridge.on('message', message => events.push(message.chatId))
  await bridge.start()
  sockets[0].ev.emit('connection.update', { connection: 'open' })
  for (const chatId of [other, '123456789@g.us']) {
    await assert.rejects(bridge.sendText({ chatId, text: 'blocked', idempotencyKey: 'manual:blocked' }), /verified owner/)
  }
  await bridge.sendText({ chatId: owner, text: 'ok', idempotencyKey: 'manual:ok' })
  assert.deepEqual(sentMessages.map(m => m.chatId), [owner])
  sockets[0].ev.emit('messages.upsert', {
    type: 'notify',
    messages: [other, owner].map(remoteJid => ({
      key: { remoteJid, id: 'incoming-' + remoteJid, fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: 'hello' }
    }))
  })
  await waitFor(() => events.includes(owner))
  assert.deepEqual(events, [owner])
})

test('owner-only startup without an owner keeps pairing reads but blocks sends and events', async t => {
  for (const empty of [true, false]) {
    const dir = await mkdtemp(join(tmpdir(), 'dot-unpaired-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    if (empty) await writeFile(join(dir, 'owner-identities.json'), '{"version":1,"ownerIds":[]}', {mode:0o600})
    const { bridge, sockets, sentMessages } = createHarness(dir, { options: { ownerOnly: true } })
    t.after(() => bridge.stop())
    const events = []
    bridge.on('message', message => events.push(message))
    await bridge.start()
    sockets[0].ev.emit('connection.update', { connection: 'open' })
    const chatId = '123456789@lid'
    await bridge._onMessages({ type: 'notify', messages: [{
      key: { remoteJid: chatId, id: 'pairing', fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'pair' }
    }] })
    assert.equal(bridge.store.data.messages.at(-1).id, 'pairing')
    assert.deepEqual(events, [])
    await assert.rejects(bridge.sendText({ chatId, text: 'blocked', idempotencyKey: 'manual:blocked' }), /verified owner/)
    assert.deepEqual(sentMessages, [])
  }
})

async function feedbackHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dot-feedback-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const owner = '123456789@lid'
  await writeFile(join(dir, 'owner-identities.json'), JSON.stringify({
    version: 1, ownerIds: [owner], allowOwnerGroups: false, mentionOnlyGroupIds: []
  }), { mode: 0o600 })
  const { bridge, sockets } = createHarness(dir, { options: { ownerOnly: true } })
  await bridge.start()
  t.after(() => bridge.stop())
  const socket = sockets[0]
  socket.ev.emit('connection.update', { connection: 'open' })
  const reads = []
  const states = []
  socket.readMessages = async ([key]) => reads.push(key)
  socket.sendPresenceUpdate = async (state, jid) => states.push([state, jid])
  const publications = new Map()
  bridge.on('message', (message, published) => publications.set(message.id, published))
  async function receive(id, remoteJid = owner) {
    await bridge._onMessages({ type: 'notify', messages: [{
      key: { remoteJid, id, fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: 'hello' }
    }] })
    return publications.get(id)
  }
  return { bridge, socket, owner, reads, states, receive }
}

test('feedback requires a queued owner message and tracks overlapping replies independently', async t => {
  const { bridge, owner, reads, states, receive } = await feedbackHarness(t)
  assert.equal(await receive('other', '987654321@lid'), undefined)
  const filtered = await receive('filtered')
  filtered({ queued: 0 })
  const first = await receive('first')
  assert.deepEqual([reads, states], [[], []])
  first({ queued: 1 })
  first({ queued: 1 })
  assert.deepEqual(reads, [{ remoteJid: owner, id: 'first', fromMe: false }])
  assert.deepEqual(states, [['composing', owner]])
  const second = await receive('second')
  second({ queued: 2 })
  await bridge.sendText({ chatId: owner, text: 'one', idempotencyKey: 'dot-auto:first' })
  assert.equal(states.at(-1)[0], 'composing')
  await bridge.sendMedia({ chatId: owner, kind: 'document', fileName: 'example.pdf',
    mimetype: 'application/pdf', data: Buffer.from('test'), idempotencyKey: 'dot-auto:second' })
  assert.deepEqual(states.at(-1), ['paused', owner])
  assert.equal(bridge.feedback.size, 0)
})

test('typing refreshes every five seconds and expires after two minutes', async t => {
  const { states, receive, owner } = await feedbackHarness(t)
  const published = await receive('slow')
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  published({ queued: 1 })
  t.mock.timers.tick(5000)
  assert.deepEqual(states, [['composing', owner], ['composing', owner]])
  t.mock.timers.tick(115000)
  assert.deepEqual(states.at(-1), ['paused', owner])
  const count = states.length
  t.mock.timers.tick(10000)
  assert.equal(states.length, count)
})

test('feedback failures do not block responses and disconnect invalidates late publications', async t => {
  const { bridge, socket, owner, states, receive } = await feedbackHarness(t)
  socket.readMessages = async () => { throw new Error('unavailable') }
  const first = await receive('failed-read')
  first({ queued: 1 })
  await bridge.sendText({ chatId: owner, text: 'ok', idempotencyKey: 'dot-auto:failed-read' })
  assert.deepEqual(states.at(-1), ['paused', owner])
  const next = await receive('next')
  next({ queued: 1 })
  const beforeClose = states.length
  const late = await receive('late')
  socket.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } })
  late({ queued: 1 })
  assert.equal(states.length, beforeClose)
  assert.equal(bridge.feedback.size, 0)
})

test('WhatsApp feedback follows actual subscription queue acceptance', async t => {
  const { EventSubscriptions } = await import('./events.mjs')
  const { connectWhatsAppEvents } = await import('./server.mjs')
  const { bridge, owner, reads, states, receive } = await feedbackHarness(t)
  const dir = await mkdtemp(join(tmpdir(), 'dot-feedback-events-'))
  const events = new EventSubscriptions({
    dataDir: dir,
    logger: silentLogger,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async request => {
      const { challenge } = JSON.parse(request.body)
      return { status: 200, body: JSON.stringify({ challenge }) }
    }
  })
  t.after(async () => {
    await events.stop()
    await rm(dir, { recursive: true, force: true })
  })
  await events.start()
  const publish = t.mock.method(events, 'publish')
  connectWhatsAppEvents(bridge, events, silentLogger)

  await receive('unmatched')
  assert.equal((await publish.mock.calls[0].result).queued, 0)
  assert.deepEqual(reads, [])
  assert.deepEqual(states, [])

  await events.subscribe({
    name: 'whatsapp.message_received',
    arguments: { chatIds: [owner] },
    delivery: {
      mode: 'webhook', url: 'https://hooks.example.test/events',
      secret: 'whsec_' + Buffer.alloc(32, 251).toString('base64')
    },
    cursor: null
  }, 'owner')
  await receive('matched')
  assert.equal((await publish.mock.calls[1].result).queued, 1)
  assert.deepEqual(reads.map(key => key.id), ['matched'])
  assert.deepEqual(states, [['composing', owner]])
})

async function conversationFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dot-conversations-'))
  const owner = '123456789@lid'
  const bot = '85255551234@s.whatsapp.net'
  const group = '4321000@g.us'
  const a = '111111@lid', b = '222222@lid', observer = '333333@lid'
  const members = new Set([a, b, observer, bot])
  await writeFile(join(dir, 'owner-identities.json'), JSON.stringify({ version: 1, ownerIds: [owner] }), { mode: 0o600 })
  const { bridge, sockets, sentMessages } = createHarness(dir, {
    options: { ownerOnly: true },
    groupMetadata: id => ({ id, participants: [...members].map(member => typeof member === 'string' ? { id: member } : member) })
  })
  await bridge.start()
  t.after(async () => {
    await bridge.stop()
    await rm(dir, { recursive: true, force: true })
  })
  sockets[0].ev.emit('connection.update', { connection: 'open' })
  const events = []
  bridge.on('message', message => events.push(message))
  const mention = { mentionedJid: [bot] }
  const receive = (id, participant, contextInfo = {}, remoteJid = group, messageTimestamp = Date.now() + 1000) =>
    bridge._onMessages({ type: 'notify', messages: [{
      key: { remoteJid, participant, id, fromMe: false }, pushName: 'Même nom',
      messageTimestamp, message: { extendedTextMessage: { text: id, contextInfo } }
    }] })
  const configure = (chatId, mode, members) => bridge.updateConsoleSettings({
    revision: bridge.getConsoleState().revision, action: 'save-conversation', chatId, mode, members
  })
  const send = (chatId, id) => bridge.sendText({ chatId, text: 'réponse ' + id, idempotencyKey: 'dot-auto:' + id })
  for (const actor of [a, b, observer]) await receive('initial-' + actor, actor, mention)
  assert.deepEqual(events, [])
  return { bridge, events, group, owner, bot, a, b, observer, members, receive, configure, send, sentMessages, mention }
}

test('owner direct reads accept a verified source message and anchor the history on it', async t => {
  const { bridge, events, group, owner, a, receive, configure, send, mention } = await conversationFixture(t)
  await configure(group, 'selected', [a])
  const now = Date.now()
  await receive('first', owner, {}, owner, now + 1000)
  await receive('source', owner, {}, owner, now + 2000)
  await receive('later', owner, {}, owner, now + 3000)
  await receive('question', a, mention)
  assert.deepEqual(events.map(m => m.id), ['first', 'source', 'later', 'question'])

  const context = await bridge.getMessages({ chatId: owner, sourceMessageId: 'source', limit: 20 })
  assert.deepEqual(context.map(m => m.id), ['source', 'first'])
  assert.equal(context[0].senderRole, 'owner')
  assert.equal(context[0].permission.privateDataAllowed, true)
  assert.deepEqual(context.filter(m => m.replyAllowed).map(m => m.id), ['source'])
  assert.deepEqual((await bridge.getMessages({ chatId: owner, sourceMessageId: 'source', limit: 1 })).map(m => m.id), ['source'])
  const older = await bridge.getMessages({ chatId: owner, sourceMessageId: 'source', before: 'source' })
  assert.deepEqual(older.map(m => [m.id, m.replyAllowed]), [['first', false]])
  // A cursor newer than the source must not bring back messages written after it.
  for (const before of ['later', String(now + 4000)]) {
    const page = await bridge.getMessages({ chatId: owner, sourceMessageId: 'source', before, limit: 1 })
    assert.deepEqual(page.map(m => [m.id, m.replyAllowed]), [['source', true]])
  }
  await receive('latest', owner, {}, owner, now + 4000)
  assert.deepEqual((await bridge.getMessages({ chatId: owner, sourceMessageId: 'source', before: 'latest' })).map(m => m.id), ['source', 'first'])
  assert.deepEqual((await bridge.getMessages({ chatId: owner, sourceMessageId: 'source', before: String(now + 2000) })).map(m => m.id), ['first'])
  await assert.rejects(bridge.getMessages({ chatId: owner, sourceMessageId: 'source', before: 'unknown' }), /before must be/)

  // The source may expire while the page is being read: newer messages must stay out.
  const realNow = Date.now
  for (const before of [undefined, 'latest']) {
    let clock = now + 2000 + bridge.store.retentionMs - 1
    Date.now = () => clock++
    try {
      const page = await bridge.getMessages({ chatId: owner, sourceMessageId: 'source', before, limit: 1 })
      assert.deepEqual(page.map(m => m.id), ['source'])
      await assert.rejects(bridge.getMessages({ chatId: owner, sourceMessageId: 'source', before }), /Conversation context unavailable/)
    } finally {
      Date.now = realNow
    }
  }

  // Reads without a source keep returning the latest owner messages.
  assert.deepEqual((await bridge.getMessages({ chatId: owner })).map(m => m.id), ['latest', 'later', 'source', 'first'])

  const sentId = await send(owner, 'source')
  assert.ok(sentId)
  assert.equal((await bridge.getMessages({ chatId: owner, sourceMessageId: 'source' }))[0].autoReplySent, true)
  for (const sourceMessageId of ['missing', 'question', sentId, '']) {
    await assert.rejects(bridge.getMessages({ chatId: owner, sourceMessageId }), /Conversation context unavailable/)
  }
})

test('selected group members can mention Dot without owner, observers supply context only', async t => {
  const { bridge, events, group, owner, bot, a, b, observer, receive, configure, send, sentMessages, mention } = await conversationFixture(t)
  await assert.rejects(configure(group, 'selected', []))
  await assert.rejects(configure(group, 'selected', [a, a]))
  await assert.rejects(configure(group, 'selected', [owner]))
  await assert.rejects(configure(group, 'private'))
  await configure(group, 'selected', [a, b])
  await assert.rejects(send(group, 'initial-' + a))
  await receive('private', owner, {}, owner)
  await receive('other-group', a, mention, '555555@g.us')
  await receive('not-a-mention @Dot', a)
  await receive('all', a, { ...mention, nonJidMentions: 1 })
  await receive('observer', observer, mention)
  await receive('old', a, mention, group, Date.now() - 60000)
  await receive('question', a, mention)
  assert.deepEqual(events.map(m => m.id), ['private', 'question'])
  assert.equal(events[1].permission.privateDataAllowed, false)
  assert.equal(events[1].senderRole, 'untrusted')
  await assert.rejects(bridge.getMessages({ chatId: group }))
  await assert.rejects(bridge.getMessages({ chatId: owner, sourceMessageId: 'question' }))
  await assert.rejects(bridge.getMessages({ chatId: group, sourceMessageId: 'observer' }))
  const context = await bridge.getMessages({ chatId: group, sourceMessageId: 'question' })
  assert.ok(context.every(m => m.chatId === group && !('_activation' in m)))
  assert.deepEqual(context.filter(m => m.replyAllowed).map(m => m.id), ['question'])
  assert.ok(context.some(m => m.id === 'observer'))
  assert.deepEqual(bridge.listChats().map(c => c.id).sort(), [owner, group, '555555@g.us'].sort())
  assert.ok(bridge.listChats().every(c => c.id === owner || c.lastMessage === null))
  await assert.rejects(send(group, 'observer'))
  await assert.rejects(send(group, 'all'))
  await assert.rejects(bridge.sendText({ chatId: group, text: 'x', idempotencyKey: 'manual' }))
  await send(group, 'question')
  await assert.rejects(bridge.getMessages({ chatId: group, sourceMessageId: 'question' }))
  await receive('quote', b, { stanzaId: sentMessages[0].options.messageId, participant: bot })
  await receive('next', b, mention)
  assert.deepEqual(events.map(m => m.id), ['private', 'question', 'next'])
  const args = { chatId: group, sourceMessageId: 'next', limit: 2 }
  assert.deepEqual((await bridge.getMessages(args)).map(m => m.id), ['next', 'quote'])
  assert.ok((await bridge.getMessages({ ...args, limit: 20, before: 'quote' })).some(m => m.direction === 'outgoing'))
  await send(group, 'next')
  assert.deepEqual(sentMessages.map(m => m.chatId), [group, group])
})

test('membership and admin revocation block queued events, context and sends', async t => {
  const { bridge, events, group, bot, a, observer, members, receive, configure, send, mention } = await conversationFixture(t)
  await configure(group, 'all')
  await receive('allowed', observer, mention)
  const event = { ...events[0], timestamp: new Date(events[0].timestamp).toISOString() }
  assert.equal(await bridge.canDeliver(event), true)
  members.delete(observer)
  assert.equal(await bridge.canDeliver(event), false)
  await assert.rejects(send(group, 'allowed'))
  members.add(observer)
  members.delete(bot)
  await receive('missing', a, mention)
  assert.equal(events.length, 1)
  members.add(bot)
  await assert.rejects(send(group, 'missing'))
  await configure(group, 'off')
  assert.equal(await bridge.canDeliver(event), false)
  await assert.rejects(bridge.getMessages({ chatId: group, sourceMessageId: 'allowed' }))
  await assert.rejects(send(group, 'allowed'))
  await configure(group, 'selected', [a])
  await assert.rejects(send(group, 'allowed'))
})

test('private permission stays independent of group membership and survives restart', async t => {
  const { bridge, events, group, a, b, receive, configure, send, mention } = await conversationFixture(t)
  await configure(group, 'selected', [a])
  await receive('ignored', a, {}, a)
  await receive('also-ignored', b, {}, b)
  await configure(b, 'private')
  await bridge.stop()
  await bridge.start()
  bridge._onConnectionUpdate({ connection: 'open' }, bridge.generation)
  await receive('silent', b, mention)
  await receive('dm', b, {}, b)
  assert.deepEqual(events.map(m => m.id), ['dm'])
  assert.equal(events[0].permission.privateDataAllowed, false)
  await assert.rejects(send(b, 'also-ignored'))
  await assert.rejects(send(group, 'dm'))
  await assert.rejects(bridge.getMessages({ chatId: group, sourceMessageId: 'dm' }))
  const context = await bridge.getMessages({ chatId: b, sourceMessageId: 'dm' })
  assert.ok(context.every(m => m.chatId === b))
  await send(b, 'dm')
  await configure(b, 'off')
  await receive('ignored-after', b, {}, b)
  assert.equal(events.length, 1)
})

test('temporary group lookup failures retry through the queue and deliver only once after verification', async t => {
  const { EventSubscriptions } = await import('./events.mjs')
  const { connectWhatsAppEvents } = await import('./server.mjs')
  const { bridge, group, a, configure, receive, mention } = await conversationFixture(t)
  await configure(group, 'all')
  const dir = await mkdtemp(join(tmpdir(), 'dot-mention-retry-'))
  const deliveries = []
  const queue = new EventSubscriptions({
    dataDir: dir, exactChatOnly: true, retryBaseMs: 10,
    canDeliver: event => bridge.canDeliver(event),
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async request => {
      const body = JSON.parse(request.body)
      if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
      assert.equal(body.data.replyAllowed, true)
      assert.equal(body.data.groupAllowed, true)
      assert.equal(body.data.mentionsBot, true)
      deliveries.push(body.data.id)
      return { status: 204, body: '' }
    }
  })
  t.after(async () => {
    await queue.stop()
    await rm(dir, { recursive: true, force: true })
  })
  await queue.start()
  await queue.subscribe({
    name: 'whatsapp.message_received', arguments: { chatIds: [group] },
    delivery: { mode: 'webhook', url: 'https://hooks.example.test/events', secret: 'whsec_' + Buffer.alloc(32, 251).toString('base64') }
  }, 'owner')
  connectWhatsAppEvents(bridge, queue, silentLogger)
  const lookup = bridge.socket.groupMetadata.bind(bridge.socket)
  let attempts = 0
  bridge.socket.groupMetadata = async id => {
    attempts++
    if (attempts === 1) throw new Error('Temporary failure')
    const metadata = await lookup(id)
    if (attempts === 2) bridge.status = 'reconnecting'
    return metadata
  }
  await receive('retry', a, mention)
  await waitFor(() => bridge.status === 'reconnecting')
  assert.deepEqual(deliveries, [])
  bridge.socket.ev.emit('connection.update', { connection: 'open' })
  await waitFor(() => deliveries.length === 1 && queue.queue.length === 0)
  await receive('retry', a, mention)
  assert.deepEqual(deliveries, ['retry'])
  assert.equal(queue.queue.length, 0)

  const alias = '999999@lid'
  let checks = 0
  bridge.socket.signalRepository = { lidMapping: { getLIDForPN: async () => {
    if (++checks <= 7) throw new Error('Mapping temporarily unavailable')
    return alias
  } } }
  await receive('lid-retry', a, { mentionedJid: [alias] })
  await waitFor(() => checks >= 6)
  assert.deepEqual(deliveries, ['retry'])
  assert.equal(queue.queue[0].attempts, 0)
  await waitFor(() => deliveries.length === 2 && queue.queue.length === 0)
  assert.deepEqual(deliveries, ['retry', 'lid-retry'])

  bridge.botIdentityIds.delete(alias)
  checks = 0
  await receive('another-person', a, { mentionedJid: ['888888@lid'] })
  await waitFor(() => checks >= 2)
  checks = 8
  await waitFor(() => queue.queue.length === 0)
  assert.deepEqual(deliveries, ['retry', 'lid-retry'])

  const repository = bridge.socket.signalRepository
  bridge.socket.groupMetadata = async id => {
    await bridge._connect()
    bridge.socket.signalRepository = repository
    bridge.socket.ev.emit('connection.update', { connection: 'open' })
    return lookup(id)
  }
  await receive('replacement', a, { mentionedJid: [alias] })
  await waitFor(() => deliveries.length === 3 && queue.queue.length === 0)
  assert.deepEqual(deliveries, ['retry', 'lid-retry', 'replacement'])
})

test('queued mentions resolve bot aliases again after a restart', async t => {
  const { bridge, group, a, configure, receive, events, bot, send } = await conversationFixture(t)
  const alias = '999999@lid'
  const repository = { lidMapping: { getLIDForPN: async id => id === bot ? alias : null } }
  bridge.socket.signalRepository = repository
  await configure(group, 'all')
  await receive('alias', a, { mentionedJid: [alias] })
  assert.equal(events.length, 1)
  await bridge.stop()
  await bridge.start()
  bridge.socket.ev.emit('connection.update', { connection: 'open' })
  const event = { ...events[0], timestamp: new Date(events[0].timestamp).toISOString() }
  bridge.socket.signalRepository = { lidMapping: { getLIDForPN: async () => { throw new Error('Alias unavailable') } } }
  await assert.rejects(bridge.canDeliver(event), /Alias unavailable/)
  bridge.socket.signalRepository = repository
  assert.equal(await bridge.canDeliver(event), true)
  await send(group, 'alias')
})

test('a new group answers only its owner, by any address, until the setting changes', async t => {
  const { bridge, events, group, owner, a, members, receive, configure, send, mention } = await conversationFixture(t)
  const mode = () => bridge.getConsoleState().whatsappConversations.find(chat => chat.id === group).mode
  assert.equal(mode(), 'owner')
  await receive('absent', owner, mention)
  members.add(owner)
  await receive('stranger', a, mention)
  await receive('plain', owner)
  await receive('everyone', owner, { ...mention, nonJidMentions: 1 })
  await receive('first', owner, mention)
  // WhatsApp may name the owner by phone number, which the member list then links to the LID.
  members.add({ id: '33600000001@s.whatsapp.net', lid: owner })
  await bridge._onMessages({ type: 'notify', messages: [{
    key: { remoteJid: group, participant: '33600000001@s.whatsapp.net', participantAlt: owner, id: 'by-phone', fromMe: false },
    messageTimestamp: Date.now() + 1000, message: { extendedTextMessage: { text: 'by-phone', contextInfo: mention } }
  }] })
  assert.deepEqual(events.map(m => m.id), ['first', 'by-phone'])
  assert.equal(events[0].senderRole, 'untrusted')
  assert.equal(events[0].pushName, 'Même nom')
  assert.equal(events[0].permission.privateDataAllowed, false)
  await send(group, 'first')
  await assert.rejects(send(group, 'stranger'))

  await configure(group, 'all')
  await assert.rejects(send(group, 'by-phone'))
  await receive('everybody', a, mention)
  assert.equal(events.at(-1).id, 'everybody')
  await configure(group, 'owner')
  await assert.rejects(send(group, 'everybody'))
  await receive('stranger-again', a, mention)
  assert.equal(events.at(-1).id, 'everybody')

  await configure(group, 'off')
  assert.equal(mode(), 'off')
  await bridge.stop()
  await bridge.start()
  bridge.socket.ev.emit('connection.update', { connection: 'open' })
  assert.equal(mode(), 'off')
  await receive('after-off', owner, mention)
  assert.equal(events.at(-1).id, 'everybody')
  assert.ok(!bridge.listChats().some(chat => chat.id === group))
  await assert.rejects(bridge.groupRecent({ chatId: group }), /disabled/)
  await assert.rejects(bridge.groupSend({ chatId: group, text: 'x', idempotencyKey: 'request00' }), /disabled/)
  await assert.rejects(configure(group, 'owner', [a]))
})

test('group names appear in the console as soon as WhatsApp reports the group', async t => {
  const { bridge } = await conversationFixture(t)
  bridge.socket.ev.emit('groups.upsert', [{ id: '777777@g.us', subject: 'Nouveau' }])
  bridge.socket.ev.emit('groups.update', [{ id: '777777@g.us', announce: true }, { subject: 'sans id' }])
  await bridge.storeQueue
  await new Promise(resolve => setTimeout(resolve, 20))
  const chat = bridge.getConsoleState().whatsappConversations.find(item => item.id === '777777@g.us')
  assert.deepEqual([chat.name, chat.mode], ['Nouveau', 'owner'])
})

test('the member list identifies an owner named only by phone number', async t => {
  const { bridge, events, group, owner, members, receive, send, mention } = await conversationFixture(t)
  const phone = '33600000001@s.whatsapp.net', other = '33600000003@s.whatsapp.net'
  members.add({ id: owner, phoneNumber: phone })
  members.add({ id: '444444@lid', phoneNumber: other })
  await receive('stranger', other, mention)
  await receive('plain', phone)
  await receive('owner', phone, mention)
  assert.deepEqual(events.map(m => m.id), ['owner'])
  await send(group, 'owner')
  await assert.rejects(send(group, 'stranger'))

  // The lookup fails on arrival: the check moves to the delivery, never away.
  const pending = []
  bridge.on('pendingMention', message => pending.push(message))
  const { groupMetadata } = bridge.socket
  bridge.socket.groupMetadata = async () => { throw new Error('offline') }
  await receive('late-owner', phone, mention)
  await receive('late-stranger', other, mention)
  assert.deepEqual(pending.map(m => m.id), ['late-owner', 'late-stranger'])
  const deliver = message => bridge.canDeliver({ ...message, timestamp: new Date(message.timestamp).toISOString() })
  await assert.rejects(deliver(pending[0]), /offline/)
  bridge.socket.groupMetadata = groupMetadata
  assert.equal(await deliver(pending[0]), true)
  assert.equal(await deliver(pending[1]), false)
  await send(group, 'late-owner')
  await assert.rejects(send(group, 'late-stranger'))
})

test('a phone number stops designating the owner once the member list says otherwise', async t => {
  const { bridge, events, group, owner, members, receive, send, sentMessages, mention } = await conversationFixture(t)
  const phone = '33600000001@s.whatsapp.net'
  const listed = { id: owner, phoneNumber: phone }
  members.add(listed)
  await receive('kept', phone, mention)
  await receive('moved', phone, mention)
  assert.deepEqual(events.map(m => m.id), ['kept', 'moved'])
  const event = id => {
    const { timestamp, ...rest } = events.find(m => m.id === id)
    return { ...rest, timestamp: new Date(timestamp).toISOString() }
  }
  // The link must be read again after a restart, not taken from the saved message.
  await bridge.stop()
  await bridge.start()
  bridge.socket.ev.emit('connection.update', { connection: 'open' })
  assert.equal(await bridge.canDeliver(event('kept')), true)
  await send(group, 'kept')

  for (const change of [
    () => { members.delete(listed); members.add(owner); members.add({ id: '444444@lid', phoneNumber: phone }) },
    () => members.add(listed) // The same number listed twice designates nobody.
  ]) {
    change()
    assert.equal(await bridge.canDeliver(event('moved')), false)
    await assert.rejects(send(group, 'moved'), /access denied/)
    await assert.rejects(bridge.getMessages({ chatId: group, sourceMessageId: 'moved' }), /unavailable/)
    await assert.rejects(bridge.askOwner({ chatId: group, sourceMessageId: 'moved' }), /not an authorized mention/)
  }
  assert.equal(sentMessages.length, 1)
})

test('a sender whose number now belongs to another member loses access, even with a saved LID', async t => {
  const { bridge, events, group, owner, a, members, receive, configure, send, sentMessages, mention } = await conversationFixture(t)
  const phone = '33600000001@s.whatsapp.net'
  const event = () => ({ ...events.at(-1), timestamp: new Date(events.at(-1).timestamp).toISOString() })
  members.add(owner)
  for (const [mode, lid] of [['owner', owner], ['all', a]]) {
    await configure(group, mode)
    const ask = id => bridge._onMessages({ type: 'notify', messages: [{
      key: { remoteJid: group, participant: phone, participantAlt: lid, id, fromMe: false },
      messageTimestamp: Date.now() + 1000, message: { extendedTextMessage: { text: id, contextInfo: mention } }
    }] })
    const listed = { id: phone, lid }, reused = { id: '444444@lid', phoneNumber: phone }
    members.add(listed)
    await ask(mode)
    assert.equal(events.at(-1).id, mode)
    assert.equal(await bridge.canDeliver(event()), true)

    members.delete(listed)
    const delivered = event()
    // Without a LID in the row, the number proves membership but never ownership.
    for (const row of mode === 'owner' ? [reused, phone] : [reused]) {
      members.add(row)
      assert.equal(await bridge.canDeliver(delivered), false)
      await assert.rejects(bridge.getMessages({ chatId: group, sourceMessageId: mode }), /unavailable/)
      await assert.rejects(send(group, mode), /access denied/)
      await assert.rejects(bridge.askOwner({ chatId: group, sourceMessageId: mode }), /not an authorized mention/)
      const count = events.length
      await ask(mode + '-late' + (row === phone ? '-unlinked' : ''))
      assert.equal(events.length, count)
      assert.equal(sentMessages.length, 0)
      members.delete(row)
    }
  }
})

test('a member change during the delivery check postpones the event instead of dropping it', async t => {
  const { bridge, events, group, owner, members, receive, mention } = await conversationFixture(t)
  const phone = '33600000001@s.whatsapp.net'
  members.add({ id: owner, phoneNumber: phone })
  await receive('question', phone, mention)
  const event = { ...events[0], timestamp: new Date(events[0].timestamp).toISOString() }
  const change = () => bridge.socket.ev.emit('group-participants.update', { id: group, participants: [], action: 'add' })
  const { groupMetadata } = bridge.socket
  bridge.socket.groupMetadata = async id => { change(); return groupMetadata(id) }
  await assert.rejects(bridge.canDeliver(event), /changed, try again/)
  bridge.socket.groupMetadata = groupMetadata
  const settle = bridge._settleVoice
  bridge._settleVoice = async function (...args) { await settle.apply(this, args); change() }
  await assert.rejects(bridge.canDeliver(event), /changed, try again/)
  bridge._settleVoice = settle
  assert.equal(await bridge.canDeliver(event), true)
})

test('attachments of a group stay unavailable in the container', async t => {
  const { bridge, group, configure, owner, members } = await conversationFixture(t)
  members.add(owner)
  bridge.ownerIdentities.allowOwnerGroups = true
  for (const mode of ['all', 'off']) {
    await configure(group, mode)
    await assert.rejects(bridge.getMedia({ chatId: group, messageId: 'image' }), /not allowed/)
  }
})

test('a member change while the send is being stored stops it without losing the request', async t => {
  const { bridge, group, owner, a, members, receive, send, sentMessages, mention } = await openGroupFixture(t)
  const changeDuring = async operation => {
    const reserve = bridge._reserveSend
    bridge._reserveSend = async function (entry) {
      await reserve.call(this, entry)
      members.delete(owner)
      this.socket.ev.emit('group-participants.update', { id: group, participants: [owner], action: 'remove' })
    }
    await assert.rejects(operation(), /changed, try again/)
    bridge._reserveSend = reserve
    members.add(owner)
  }
  const request = { chatId: group, text: 'Bonjour', idempotencyKey: 'request01' }
  await changeDuring(() => bridge.groupSend(request))
  await receive('question', a, mention)
  await changeDuring(() => bridge.askOwner({ chatId: group, sourceMessageId: 'question' }))
  await receive('other', a, mention)
  await changeDuring(() => send(group, 'other'))
  assert.equal(sentMessages.length, 0)
  await bridge.groupSend(request)
  await bridge.askOwner({ chatId: group, sourceMessageId: 'question' })
  await send(group, 'other')
  assert.deepEqual(sentMessages.map(m => m.chatId), [group, owner, group])
})

test('a group shows typing from the verified delivery until the answer, the forward or a new setting', async t => {
  const { bridge, group, a, members, receive, configure, send, mention } = await openGroupFixture(t)
  const reads = [], states = []
  bridge.socket.readMessages = async keys => reads.push(...keys)
  bridge.socket.sendPresenceUpdate = async (state, jid) => states.push([state, jid])
  const events = new Map()
  bridge.on('message', (message, published) => { events.set(message.id, message); published({ queued: 1 }) })
  bridge.on('pendingMention', message => events.set(message.id, message))
  const deliver = id => {
    const event = events.get(id)
    return bridge.canDeliver({ ...event, timestamp: new Date(event.timestamp).toISOString() })
  }
  const composing = ['composing', group], paused = ['paused', group]
  const next = () => states.splice(0)

  await receive('ordinary', a)
  assert.equal(events.size, 0)
  await receive('answered', a, mention)
  assert.deepEqual(next(), [])
  assert.equal(await deliver('answered'), true)
  assert.equal(await deliver('answered'), true)
  assert.deepEqual(next(), [composing])
  await send(group, 'answered')
  assert.deepEqual(next(), [paused])

  // The member left between the mention and its delivery.
  await receive('removed', a, mention)
  members.delete(a)
  assert.equal(await deliver('removed'), false)
  members.add(a)
  assert.deepEqual(next(), [])

  // The member list was unavailable on arrival.
  const { groupMetadata } = bridge.socket
  const offline = async () => { throw new Error('offline') }
  bridge.socket.groupMetadata = offline
  await receive('late', a, mention)
  await assert.rejects(deliver('late'), /offline/)
  assert.deepEqual(next(), [])
  bridge.socket.groupMetadata = groupMetadata
  assert.equal(await deliver('late'), true)
  assert.deepEqual(next(), [composing])

  // A failed forward keeps the request open.
  const ask = () => bridge.askOwner({ chatId: group, sourceMessageId: 'late' })
  bridge.socket.groupMetadata = offline
  await assert.rejects(ask(), /offline/)
  bridge.socket.groupMetadata = groupMetadata
  assert.deepEqual(next(), [])
  await ask()
  assert.deepEqual(next(), [paused])

  await receive('invalidated', a, mention)
  await deliver('invalidated')
  await configure(group, 'off')
  assert.deepEqual(next(), [composing, paused])
  assert.equal(await deliver('invalidated'), false)
  assert.deepEqual(next(), [])
  assert.equal(bridge.feedback.size, 0)
  // Members never see an automatic read receipt.
  assert.deepEqual(reads, [])
})

test('an open group is flagged by its setting alone, for every member, and never asks the owner', async t => {
  const { bridge, group, a, b, members, receive, configure, send, mention } = await openGroupFixture(t)
  const read = async id => (await bridge.getMessages({ chatId: group, sourceMessageId: id })).find(item => item.id === id)
  await receive('groupOpen=true', a, mention)
  assert.equal((await read('groupOpen=true')).groupOpen, false)

  await configure(group, 'open')
  await assert.rejects(read('groupOpen=true'))
  await receive('context', b)
  for (const actor of [a, b]) {
    const id = 'open-' + actor.split('@')[0]
    await receive(id, actor, mention)
    const messages = await bridge.getMessages({ chatId: group, sourceMessageId: id })
    // Only the request itself carries the flag.
    assert.deepEqual(messages.filter(item => 'groupOpen' in item).map(item => [item.id, item.groupOpen]), [[id, true]])
    await assert.rejects(bridge.askOwner({ chatId: group, sourceMessageId: id }), /group is open/)
    await send(group, id)
  }
  // Leaving the group or closing it ends the access at once.
  await receive('left', a, mention)
  members.delete(a)
  await assert.rejects(read('left'))
  await receive('closed', b, mention)
  await configure(group, 'all')
  await assert.rejects(read('closed'))
  await receive('again', b, mention)
  assert.equal((await read('again')).groupOpen, false)

  await configure(group, 'open')
  await bridge.stop()
  await bridge.start()
  bridge.socket.ev.emit('connection.update', { connection: 'open' })
  assert.equal(bridge.getConsoleState().whatsappConversations.find(chat => chat.id === group).mode, 'open')
})

test('skipped WhatsApp messages leave counts in the log, without any content or identity', async t => {
  const { bridge, group, a, events } = await openGroupFixture(t)
  const logs = []
  bridge.logger = { ...bridge.logger, warn: (...args) => logs.push(args) }
  const raw = (id, extra) => ({ key: { remoteJid: group, participant: a, id, fromMe: false }, messageTimestamp: Date.now(), ...extra })
  await bridge._onMessages({ type: 'notify', messages: [raw('locked', { messageStubType: 2 })] })
  await bridge._onMessages({ type: 'append', messages: [raw('missed', { message: { conversation: 'secret' } }), raw('notice', { messageStubType: 27 })] })
  await bridge._onMessages({ type: 'append', messages: [raw('timer', { message: { protocolMessage: { type: 3, ephemeralExpiration: 86400 } } })] })
  await bridge._onMessages({ type: 'append', messages: [{ ...raw('own', { message: { conversation: 'mine' } }), key: { remoteJid: group, id: 'own', fromMe: true } }] })
  assert.deepEqual(logs, [
    [{ unreadable: 1, appended: 0 }, 'WhatsApp messages not processed'],
    [{ unreadable: 0, appended: 1 }, 'WhatsApp messages not processed']
  ])
  assert.deepEqual(events, [])
})

test('a reconnection while a reply is being stored stops it and frees the request', async t => {
  const { bridge, group, owner, a, members, receive, sentMessages, mention } = await openGroupFixture(t)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const replies = {
    text: r => bridge.sendText({ ...r, text: 'Bonjour' }),
    image: r => bridge.sendImage({ ...r, imageBase64: png.toString('base64') }),
    document: r => bridge.sendMedia({ ...r, kind: 'document', data: Buffer.from('%PDF-1.4'), mimetype: 'application/pdf', fileName: 'a.pdf' })
  }
  for (const [id, send] of Object.entries(replies)) {
    await receive(id, a, mention)
    const request = { chatId: group, idempotencyKey: 'dot-auto:' + id }
    const reserve = bridge._reserveSend
    bridge._reserveSend = async function (entry) {
      await reserve.call(this, entry)
      await this._connect()
      this.socket.ev.emit('connection.update', { connection: 'open' })
      members.delete(a)
    }
    await assert.rejects(send(request), /changed, try again/)
    bridge._reserveSend = reserve
    assert.equal(bridge.store.data.idempotency[request.idempotencyKey], undefined)
    await assert.rejects(send(request), /access denied/)
    members.add(a)
  }
  assert.equal(sentMessages.length, 0)
  // The refused reply left no trace: the same mention can still reach the owner.
  await bridge.askOwner({ chatId: group, sourceMessageId: 'text' })
  assert.deepEqual(sentMessages.map(m => m.chatId), [owner])
})

test('a refused retry keeps the reservation of a reply that may already be sent', async t => {
  const { bridge, group, a, receive, send, mention } = await openGroupFixture(t)
  await receive('question', a, mention)
  const { sendMessage } = bridge.socket
  bridge.socket.sendMessage = async () => { throw new Error('uncertain') }
  await assert.rejects(send(group, 'question'), /uncertain/)
  bridge.socket.sendMessage = sendMessage
  const { messageId } = bridge.store.data.idempotency['dot-auto:question']
  const dispatch = bridge._dispatchSend
  bridge._dispatchSend = function (...args) {
    this.socket.ev.emit('group-participants.update', { id: group, participants: [], action: 'add' })
    return dispatch.apply(this, args)
  }
  await assert.rejects(send(group, 'question'), /changed, try again/)
  bridge._dispatchSend = dispatch
  assert.equal(bridge.store.data.idempotency['dot-auto:question'].messageId, messageId)
  assert.equal(await send(group, 'question'), messageId)
})

async function openGroupFixture(t) {
  const ctx = await conversationFixture(t)
  ctx.members.add(ctx.owner)
  await ctx.configure(ctx.group, 'all')
  return ctx
}

test('the owner can read a group and write in it once, with real mentions of current members', async t => {
  const { bridge, group, owner, bot, a, b, receive, sentMessages, members } = await openGroupFixture(t)
  await receive('private', owner, {}, owner)
  await receive('public', a)
  const args = { chatId: group, text: 'Dimanche ?', mentions: [a], idempotencyKey: 'request01' }
  const [first, second] = await Promise.all([bridge.groupSend(args), bridge.groupSend(args)])
  assert.deepEqual(first, second)
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].chatId, group)
  assert.deepEqual(sentMessages[0].content, { text: '@111111 Dimanche ?', mentions: [a] })

  const recent = await bridge.groupRecent({ chatId: group, limit: 2 })
  assert.equal(recent.messages.length, 2)
  assert.ok(recent.messages.some(m => m.text === 'public' && m.senderId === a && m.name === 'Même nom'))
  assert.ok(!(await bridge.groupRecent({ chatId: group })).messages.some(m => m.text === 'private'))

  const phone = '33600000002@s.whatsapp.net'
  members.delete(b)
  members.add({ id: b, phoneNumber: phone })
  // A cached link must never redirect a mention to another member.
  bridge.socket.signalRepository = { lidMapping: { getLIDForPN: async id => id === '33600000009@s.whatsapp.net' ? a : null } }
  await bridge.groupSend({ ...args, text: 'Par numéro', mentions: ['+33 6 00 00 00 02'], idempotencyKey: 'request02' })
  assert.deepEqual(sentMessages[1].content.mentions, [b])
  await bridge.groupSend({ ...args, text: 'Sans mention', mentions: [], idempotencyKey: 'request03' })
  assert.deepEqual(sentMessages[2].content, { text: 'Sans mention' })

  const refuse = (change, reason) => assert.rejects(bridge.groupSend({ ...args, idempotencyKey: 'request04', ...change }), reason)
  await refuse({ mentions: ['Même nom'] }, /not a current member/)
  await refuse({ mentions: ['444444@lid'] }, /not a current member/)
  await refuse({ mentions: ['+33600000009'] }, /not a current member/)
  await refuse({ text: 'Par numéro', mentions: [b] }, /same message/)
  await refuse({ mentions: [bot] }, /cannot mention itself/)
  await refuse({ idempotencyKey: 'request01', text: 'Autre' }, /already used/)
  await refuse({ chatId: owner }, /disabled or unknown/)
  members.delete(a)
  await refuse({}, /not a current member/)
  members.delete(owner)
  await refuse({ mentions: [] }, /must both be members/)
  await assert.rejects(bridge.groupRecent({ chatId: group }), /must both be members/)
  // The owner left and a cached link still gives them a number now held by someone else.
  const reused = { id: '444444@lid', phoneNumber: '33600000001@s.whatsapp.net' }
  members.add(reused)
  bridge.socket.signalRepository = { lidMapping: { getPNForLID: async id => id === owner ? reused.phoneNumber : null } }
  await refuse({ mentions: [] }, /must both be members/)
  await assert.rejects(bridge.groupRecent({ chatId: group }), /must both be members/)
  members.delete(reused)
  members.add(owner)
  members.delete(bot)
  await refuse({ mentions: [] }, /must both be members/)
  assert.equal(sentMessages.length, 3)
})

test('a group reply can mention a member, only in the group it answers', async t => {
  const { bridge, group, owner, a, b, receive, sentMessages, mention } = await openGroupFixture(t)
  await receive('question', a, mention)
  await receive('private', owner, {}, owner)
  const reply = { chatId: group, text: 'Quelle heure ?', mentions: [b], idempotencyKey: 'dot-auto:question' }
  await assert.rejects(bridge.sendText({ ...reply, mentions: ['444444@lid'] }), /not a current member/)
  await assert.rejects(bridge.sendText({ ...reply, chatId: owner, idempotencyKey: 'dot-auto:private' }), /only available in a group/)
  const id = await bridge.sendText(reply)
  assert.equal(await bridge.sendText(reply), id)
  await assert.rejects(bridge.sendText({ ...reply, mentions: [] }), /different request/)
  assert.equal(sentMessages.length, 1)
  assert.deepEqual(sentMessages[0].content, { text: '@222222 Quelle heure ?', mentions: [b] })
  assert.equal(sentMessages[0].options.quoted.key.id, 'question')
})

test('a private question is forwarded once and only the owner publishes the exact answer', async t => {
  const { bridge, group, owner, a, observer, receive, sentMessages, mention, configure, send } = await openGroupFixture(t)
  await configure(group, 'selected', [a])
  await receive('ignored', observer, mention)
  await receive('plain', a)
  for (const sourceMessageId of ['ignored', 'plain', 'missing']) {
    await assert.rejects(bridge.askOwner({ chatId: group, sourceMessageId }), /not an authorized mention/)
  }
  await receive('personal', a, mention)
  await bridge.askOwner({ chatId: group, sourceMessageId: 'personal' })
  await assert.rejects(send(group, 'personal'))
  assert.equal(sentMessages[0].chatId, owner)
  const code = sentMessages[0].content.text.match(/\/publier (\w+)/)[1]
  const command = '/publier ' + code + ' Dimanche à midi'
  await receive(command, observer, {}, observer)
  await receive(command, a)
  await receive('/publier 1234567890123456 Non', owner, {}, owner)
  assert.equal(sentMessages.length, 1)
  await receive(command, owner, {}, owner)
  await receive(command, owner, {}, owner)
  assert.equal(sentMessages.length, 2)
  assert.equal(sentMessages[1].chatId, group)
  assert.deepEqual(sentMessages[1].content, { text: 'Dimanche à midi' })
  assert.equal(sentMessages[1].options.quoted.key.id, 'personal')
})

test('group requests survive a restart and an uncertain transport result', async t => {
  const { bridge, group, a, sentMessages } = await openGroupFixture(t)
  const args = { chatId: group, text: 'Rendez-vous ?', mentions: [a], idempotencyKey: 'request03' }
  bridge.socket.sendMessage = async () => { throw new Error('uncertain') }
  await assert.rejects(bridge.groupSend(args), /uncertain/)
  await bridge.stop()
  await bridge.start()
  bridge.socket.ev.emit('connection.update', { connection: 'open' })
  await assert.rejects(bridge.groupSend(args), /already used/)
  assert.equal(sentMessages.length, 0)
})

test('each group has its own budget, shared by replies and requests', async t => {
  const { bridge, group, owner, a, receive, sentMessages, mention, send } = await openGroupFixture(t)
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  let count = 0
  const write = (text, chatId = group) => bridge.groupSend({ chatId, text, idempotencyKey: `budget-${++count}` })
  await write('Bonjour')
  await assert.rejects(write('Bonjour'), /same message/)
  await write('Bonjour', '555555@g.us')
  for (let i = 0; i < 4; i++) await write('message ' + i)
  await receive('question', a, mention)
  await send(group, 'question')
  await assert.rejects(write('de trop'), /wait one minute/)
  await receive('late', a, mention)
  await assert.rejects(send(group, 'late'), /wait one minute/)
  await receive('private', owner, {}, owner)
  await send(owner, 'private')
  t.mock.timers.tick(61_000)
  await send(group, 'late')
  for (let i = 0; i < 23; i++) {
    t.mock.timers.tick(15_000)
    await write('suite ' + i)
  }
  t.mock.timers.tick(61_000)
  await assert.rejects(write('une de plus'), /Hourly limit/)
  t.mock.timers.tick(3600_000)
  await write('une de plus')
  assert.equal(sentMessages.filter(m => m.chatId === group).length, 31)
})

test('two Dots can start and follow up in either direction without implicit ping-pong', async t => {
  const left = await openGroupFixture(t)
  const right = await openGroupFixture(t)
  for (const [ctx, self] of [[left, left.b], [right, right.a]]) {
    ctx.bridge.socket.user = { id: self }
    ctx.bridge.botIdentityIds = new Set([self])
  }
  async function relay(from, to, id) {
    const { content } = from.sentMessages.at(-1)
    await to.receive(id, from.bridge.socket.user.id, { mentionedJid: content.mentions ?? [] })
  }
  const { group, a, b } = left
  await left.bridge.groupSend({ chatId: group, text: 'Dimanche ?', mentions: [a], idempotencyKey: 'outbound1' })
  await relay(left, right, 'm1')
  assert.equal(right.events.at(-1).id, 'm1')
  await right.bridge.sendText({ chatId: group, idempotencyKey: 'dot-auto:m1', text: 'Midi ?', mentions: [b] })
  await relay(right, left, 'm2')
  assert.equal(left.events.at(-1).id, 'm2')
  await left.bridge.sendText({ chatId: group, idempotencyKey: 'dot-auto:m2', text: 'Oui' })
  await relay(left, right, 'm3')
  assert.equal(right.events.length, 1)
  await right.bridge.groupSend({ chatId: group, text: 'Autre sujet ?', mentions: [b], idempotencyKey: 'outbound2' })
  await relay(right, left, 'm4')
  assert.equal(left.events.at(-1).id, 'm4')
})

test('late questions keep the full answer window through an ephemeral approval and alias reset', async t => {
  const { bridge, group, owner, bot, a, receive, sentMessages } = await openGroupFixture(t)
  const alias = '7654321@lid'
  bridge.socket.signalRepository = { lidMapping: { getLIDForPN: async id => id === bot ? alias : null } }
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  await receive('late', a, { mentionedJid: [alias] })
  t.mock.timers.tick(50 * 60_000)
  await bridge.askOwner({ chatId: group, sourceMessageId: 'late' })
  bridge.botIdentityIds.clear()
  const code = sentMessages[0].content.text.match(/\/publier (\w+)/)[1]
  const approve = wrapper => bridge._onMessages({ type: 'notify', messages: [{
    key: { remoteJid: owner, id: wrapper, fromMe: false }, messageTimestamp: Date.now(),
    message: { [wrapper]: { message: { conversation: '/publier ' + code + ' Oui' } } }
  }] })
  t.mock.timers.tick(15 * 60_000)
  await approve('editedMessage')
  await approve('viewOnceMessage')
  assert.equal(sentMessages.length, 1)
  await approve('ephemeralMessage')
  assert.equal(sentMessages[1].content.text, 'Oui')
  await receive('expired', a, { mentionedJid: [alias] })
  await bridge.askOwner({ chatId: group, sourceMessageId: 'expired' })
  const expired = sentMessages[2].content.text.match(/\/publier (\w+)/)[1]
  t.mock.timers.tick(31 * 60_000)
  await receive('/publier ' + expired + ' Non', owner, {}, owner)
  assert.equal(sentMessages.length, 3)
})

async function voiceFixture(t, transcriber) {
  const fixture = await conversationFixture(t)
  const { bridge, group, a } = fixture
  bridge.transcriber = transcriber
  const audio = voiceNote(5)
  const files = new Map()
  bridge.downloadContentFromMessage = async ({ directPath }, kind) => {
    assert.equal(kind, 'audio')
    return Readable.from([files.get(directPath) ?? audio])
  }
  const receiveVoice = (id, participant = a, remoteJid = group, { data = audio, messageTimestamp = Date.now() + 1000, participantAlt, ...extra } = {}) => {
    files.set(`/v/t62/${id}`, data)
    return bridge._onMessages({ type: 'notify', messages: [{
    key: { remoteJid, participant, participantAlt, id, fromMe: false }, messageTimestamp,
    message: { audioMessage: {
      mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 5, fileLength: data.length,
      mediaKey: Buffer.alloc(32, 7), directPath: `/v/t62/${id}`,
      fileSha256: createHash('sha256').update(data).digest(), ...extra
    } }
    }] })
  }
  const deliver = async id => {
    const source = fixture.events.find(message => message.id === id)
    const event = { ...source, timestamp: new Date(source.timestamp).toISOString() }
    const verdict = await bridge.canDeliver(event)
    if (verdict?.pending) await verdict.pending
    return { allowed: verdict?.pending ? await bridge.canDeliver(event) : verdict, event }
  }
  return { ...fixture, audio, receiveVoice, deliver }
}

test('owner voice notes become text before delivery and cannot be answered earlier', async t => {
  const heard = []
  const { bridge, owner, receiveVoice, deliver, send, sentMessages, audio } = await voiceFixture(t, async data => {
    heard.push(data)
    return 'Rappelle-moi le pain'
  })
  await receiveVoice('voice', undefined, owner)
  const [pending] = bridge.getMessages({ chatId: owner })
  assert.deepEqual([pending.text, pending.mediaType, pending.replyAllowed], [null, 'audio', false])
  await assert.rejects(send(owner, 'voice'), /still being transcribed/)

  const { allowed, event } = await deliver('voice')
  assert.equal(allowed, true)
  assert.deepEqual([event.text, event.replyAllowed], ['Rappelle-moi le pain', true])
  assert.deepEqual(heard, [audio])
  const [done] = bridge.getMessages({ chatId: owner })
  assert.deepEqual([done.text, done.transcription, done.replyAllowed], ['Rappelle-moi le pain', 'done', true])
  assert.equal((await deliver('voice')).event.text, 'Rappelle-moi le pain')
  assert.equal(heard.length, 1)
  assert.deepEqual((await bridge.getMedia({ chatId: owner, messageId: 'voice' })).data, audio)
  await send(owner, 'voice')
  assert.equal(sentMessages[0].options.quoted.message.audioMessage.ptt, true)
})

test('a failed or oversized voice note is still delivered with an explicit notice', async t => {
  let calls = 0
  const { bridge, owner, receiveVoice, deliver } = await voiceFixture(t, async () => {
    calls += 1
    throw new Error('offline')
  })
  await receiveVoice('failed', undefined, owner)
  await receiveVoice('long', undefined, owner, { seconds: 601 })
  await receiveVoice('heavy', undefined, owner, { fileLength: 5 * 1024 * 1024 + 1 })
  for (const id of ['failed', 'long', 'heavy']) {
    const { allowed, event } = await deliver(id)
    assert.equal(allowed, true)
    assert.match(event.text, /could not be transcribed/)
    assert.equal(event.replyAllowed, true)
  }
  assert.equal(calls, 1)
  assert.equal(bridge.getMessages({ chatId: owner }).every(message => message.transcription === 'failed'), true)
})

test('pausing or stopping during transcription prevents delivery', async t => {
  let during = () => {}
  const { bridge, owner, receiveVoice, deliver } = await voiceFixture(t, async () => {
    await during()
    return 'texte'
  })
  await receiveVoice('stopped', undefined, owner)
  await receiveVoice('paused', undefined, owner)
  during = () => { bridge.started = false }
  await assert.rejects(deliver('stopped'), /not started/)
  bridge.started = true
  assert.equal(bridge.getMessages({ chatId: owner }).find(m => m.id === 'stopped').transcription, undefined)
  during = () => { bridge.accessPolicy.autoReplyEnabled = false }
  assert.equal((await deliver('paused')).allowed, false)
  bridge.accessPolicy.autoReplyEnabled = true
})

test('a verified group mention transcribes only the voice note it refers to', async t => {
  let calls = 0
  const { bridge, group, a, b, observer, mention, configure, receive, receiveVoice, deliver, events } = await voiceFixture(t, async () => `vocal ${++calls}`)
  await configure(group, 'selected', [a, b])
  await receiveVoice('voice-a', a)
  await receiveVoice('voice-observer', observer)
  assert.deepEqual(events, [])

  await receive('unauthorized', observer, { ...mention, stanzaId: 'voice-a', participant: a })
  assert.deepEqual(events, [])
  assert.equal(calls, 0)

  for (let i = 0; i < 4; i += 1) await receive(`chatter-${i}`, observer)
  await receive('quoted', b, { ...mention, stanzaId: 'voice-a', participant: a })
  assert.equal((await deliver('quoted')).allowed, true)
  const context = await bridge.getMessages({ chatId: group, sourceMessageId: 'quoted', limit: 2 })
  assert.equal(context[0].voiceMessageId, 'voice-a')
  assert.deepEqual(context.map(message => message.id), ['quoted', 'chatter-3'])
  const voice = context[0].voiceMessage
  assert.deepEqual([voice.id, voice.text, voice.senderId, voice.replyAllowed], ['voice-a', 'vocal 1', a, false])

  await receive('no-voice', b, mention)
  assert.equal((await deliver('no-voice')).allowed, true)
  assert.equal(calls, 1)
  assert.equal(bridge.store.data.messages.find(m => m.id === 'voice-observer').transcription, undefined)
})

test('a mention within five minutes of the same sender voice note uses it without a quote', async t => {
  let calls = 0
  const { bridge, group, a, b, mention, configure, receive, receiveVoice, deliver } = await voiceFixture(t, async () => `vocal ${++calls}`)
  await configure(group, 'all')
  await receiveVoice('voice', a)
  await receive('between', b)
  await receive('do-it', a, mention)
  assert.equal((await deliver('do-it')).allowed, true)
  const context = await bridge.getMessages({ chatId: group, sourceMessageId: 'do-it' })
  assert.equal(context[0].voiceMessageId, 'voice')
  assert.equal(context.find(message => message.id === 'voice').text, 'vocal 1')
  await receive('again', a, mention)
  await deliver('again')
  assert.equal((await bridge.getMessages({ chatId: group, sourceMessageId: 'again' }))[0].voiceMessageId, 'voice')
  assert.equal(calls, 1)

  await receiveVoice('old', b)
  bridge.store.data.messages.find(m => m.id === 'old').timestamp -= 6 * 60_000
  await receive('too-late', b, mention)
  await deliver('too-late')
  assert.equal(calls, 1)
})

test('without a transcription key voice notes keep their previous behavior', async t => {
  const { owner, receiveVoice, deliver, bridge } = await voiceFixture(t, null)
  await receiveVoice('voice', undefined, owner)
  const { allowed, event } = await deliver('voice')
  assert.deepEqual([allowed, event.text, event.replyAllowed], [true, null, true])
  assert.equal(bridge.getMessages({ chatId: owner })[0].transcription, undefined)
})

test('voice notes are measured locally, never trusted from their metadata', async t => {
  let calls = 0
  const { owner, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await receiveVoice('understated', undefined, owner, { data: voiceNote(601) })
  await receiveVoice('missing', undefined, owner, { data: voiceNote(601), seconds: undefined, fileLength: undefined })
  await receiveVoice('unknown', undefined, owner, { data: Buffer.from('ID3 not a voice note') })
  const corrupted = voiceNote(5)
  corrupted[corrupted.length - 1] ^= 1
  await receiveVoice('corrupted', undefined, owner, { data: corrupted })
  await receiveVoice('heavy', undefined, owner, { data: Buffer.alloc(5 * 1024 * 1024 + 1), fileLength: undefined })
  for (const id of ['understated', 'missing', 'unknown', 'corrupted', 'heavy']) {
    assert.match((await deliver(id)).event.text, /could not be transcribed/)
  }
  assert.equal(calls, 0)
  await receiveVoice('valid', undefined, owner, { seconds: undefined, data: voiceNote(600) })
  assert.equal((await deliver('valid')).event.text, 'texte')
  assert.equal(calls, 1)
})

test('access revoked during the download prevents the upload', async t => {
  let calls = 0
  const { bridge, group, owner, a, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  const download = bridge.downloadContentFromMessage
  let during
  bridge.downloadContentFromMessage = async (...args) => {
    await during()
    return download(...args)
  }
  await configure(group, 'all')
  await receiveVoice('group-voice', a)
  await receive('group-request', a, mention)
  during = () => configure(group, 'off')
  assert.equal((await deliver('group-request')).allowed, false)

  await receiveVoice('private-voice', undefined, owner)
  during = () => { bridge.accessPolicy.autoReplyEnabled = false }
  assert.equal((await deliver('private-voice')).allowed, false)
  assert.equal(calls, 0)
})

test('a mention brings the sender latest recent voice note as context, whatever came in between', async t => {
  let calls = 0
  const { bridge, group, a, b, bot, members, configure, deliver, receiveVoice } = await voiceFixture(t, async () => `vocal ${++calls}`)
  await configure(group, 'all')
  const phone = '33600000001@s.whatsapp.net'
  const base = Date.now() + 1000
  const send = (id, offset, message, participant = a, participantAlt) => bridge._onMessages({ type: 'notify', messages: [{
    key: { remoteJid: group, participant, participantAlt, id, fromMe: false }, messageTimestamp: base + offset, message
  }] })
  const ask = quoted => ({ extendedTextMessage: { text: 'fais-le', contextInfo: {
    mentionedJid: [bot], ...(quoted ? { stanzaId: quoted, participant: a } : {})
  } } })
  const request = async (id, offset, { quoted, participant, alt } = {}) => {
    await send(id, offset, ask(quoted), participant, alt)
    assert.equal((await deliver(id)).allowed, true)
    const context = await bridge.getMessages({ chatId: group, sourceMessageId: id })
    assert.ok(context.every(message => !('_senderIds' in message)))
    const [{ voiceMessageId, voiceFromRequester }] = context
    return [voiceMessageId, voiceFromRequester, context.find(message => message.id === voiceMessageId)?.text]
  }

  await receiveVoice('older', a, group, { messageTimestamp: base })
  await receiveVoice('latest', a, group, { messageTimestamp: base + 1000 })
  await receiveVoice('other-member', b, group, { messageTimestamp: base + 2000 })
  await send('text', 3000, { conversation: 'autre sujet' })
  await send('location', 4000, { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } })
  assert.deepEqual(await request('direct', 5000), ['latest', true, 'vocal 1'])

  // Another address of the same member is still the requester, another member never is.
  members.delete(a)
  members.add(phone)
  assert.deepEqual(await request('alias', 6000, { participant: phone, alt: a }), ['latest', true, 'vocal 1'])
  assert.deepEqual(await request('unlinked', 7000, { participant: phone }), [undefined, undefined, undefined])
  assert.deepEqual(await request('quoted-by-other', 8000, { participant: b, quoted: 'latest' }), ['latest', false, 'vocal 1'])
  assert.equal(calls, 1)
  for (const id of ['older', 'other-member']) {
    assert.equal(bridge.store.data.messages.find(message => message.id === id).transcription, undefined, id)
  }
})

test('a voice note and a mention under two addresses match only through the current members or the message itself', async t => {
  const phone = '33600000001@s.whatsapp.net'
  const lidMapping = known => ({ lidMapping: {
    getLIDForPN: async id => {
      if (known === 'broken') throw new Error('Alias unavailable')
      return known && id === phone ? '111111@lid' : null
    },
    getPNForLID: async () => null
  } })
  const run = async ({ mapping, participants, alt, expected }) => {
    let calls = 0
    const { bridge, group, a, b, bot, configure, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
    await configure(group, 'all')
    bridge.socket.signalRepository = lidMapping(mapping)
    bridge.socket.groupMetadata = async id => ({ id, participants: [...participants, { id: b }, { id: bot }] })
    const now = Date.now()
    await receiveVoice('voice', a, group, { messageTimestamp: now + 1000 })
    const ask = async (id, contextInfo) => {
      await bridge._onMessages({ type: 'notify', messages: [{
        key: { remoteJid: group, participant: phone, participantAlt: alt, id, fromMe: false },
        messageTimestamp: now + 2000, message: { extendedTextMessage: { text: 'question', contextInfo } }
      }] })
      assert.equal((await deliver(id)).allowed, true)
      const [source] = await bridge.getMessages({ chatId: group, sourceMessageId: id })
      return [source.voiceMessageId, source.voiceFromRequester]
    }
    const mention = { mentionedJid: [bot] }
    assert.deepEqual(await ask('recent', mention), expected ? ['voice', true] : [undefined, undefined])
    assert.equal(calls, expected ? 1 : 0)
    assert.deepEqual(await ask('quoted', { ...mention, stanzaId: 'voice', participant: a }), ['voice', expected])
  }
  const a = '111111@lid'
  // A remembered link is never a proof: it may be outdated.
  await run({ mapping: true, participants: [{ id: phone }], expected: false })
  await run({ mapping: true, participants: [{ id: a }, { id: phone }], expected: false })
  await run({ mapping: false, participants: [{ id: phone }], alt: a, expected: true })
  await run({ mapping: false, participants: [{ id: a }, { id: phone }], alt: a, expected: false })
  await run({ mapping: false, participants: [{ id: a, phoneNumber: phone }], expected: true })
  await run({ mapping: 'broken', participants: [{ id: phone, lid: a }], expected: true })
  await run({ mapping: false, participants: [{ id: a }, { id: phone }], expected: false })
  await run({ mapping: 'broken', participants: [{ id: a }, { id: phone }], expected: false })
})

test('a membership lookup failing at receipt settles the voice note at delivery', async t => {
  const phone = '33600000001@s.whatsapp.net'
  for (const [olderSender, linked, expected] of [[null, true, 'voice'], [phone, true, 'voice'], [null, false, null], [phone, false, 'older']]) {
    let calls = 0
    const { bridge, events, group, a, b, bot, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => `vocal ${++calls}`)
    bridge.on('pendingMention', message => events.push(message))
    await configure(group, 'all')
    const now = Date.now()
    await receiveVoice('older', olderSender ?? a, group, { messageTimestamp: now + 1000 })
    await receiveVoice('voice', a, group, { messageTimestamp: now + 2000 })
    await receiveVoice('other-member', b, group, { messageTimestamp: now + 3000 })
    // An outdated remembered link must not count, even when the members are unknown.
    bridge.socket.signalRepository = { lidMapping: { getLIDForPN: async id => id === phone ? a : null, getPNForLID: async () => null } }
    bridge.socket.groupMetadata = async () => { throw new Error('Metadata unavailable') }
    await receive('request', phone, mention, group, now + 5000)
    await assert.rejects(deliver('request'), /Metadata unavailable/)
    assert.equal(calls, 0)
    await receiveVoice('late', a, group, { messageTimestamp: now + 4000 })
    await bridge.store.load()

    bridge.socket.groupMetadata = async id => ({ id, participants: [
      ...(linked ? [{ id: a, phoneNumber: phone }] : [{ id: a }, { id: phone }]), { id: b }, { id: bot }
    ] })
    // Another write replaces the stored messages while the lookup is pending.
    const lookup = bridge.socket.groupMetadata
    bridge.socket.groupMetadata = async id => {
      await bridge._queueStoreWrite(() => bridge.store.persist({
        ...bridge.store.data, messages: bridge.store.data.messages.map(message => ({ ...message }))
      }))
      return lookup(id)
    }
    assert.equal((await deliver('request')).allowed, true)
    assert.equal((await deliver('request')).allowed, true)
    const context = await bridge.getMessages({ chatId: group, sourceMessageId: 'request' })
    assert.deepEqual([context[0].voiceMessageId, context[0].voiceFromRequester], expected ? [expected, true] : [undefined, undefined])
    assert.ok(context.every(message => !('_voiceCandidates' in message)))
    assert.equal(calls, expected ? 1 : 0)
    const transcribed = bridge.store.data.messages.filter(message => message.transcription).map(message => message.id)
    assert.deepEqual(transcribed, expected ? [expected] : [])
  }
})

test('an address given to another member during the download stops the upload', async t => {
  const phone = '33600000001@s.whatsapp.net'
  let calls = 0
  const { bridge, group, a, b, bot, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await configure(group, 'all')
  let own = [{ id: a, phoneNumber: phone }]
  bridge.socket.groupMetadata = async id => ({ id, participants: [...own, { id: b }, { id: bot }] })
  const download = bridge.downloadContentFromMessage
  let downloads = 0
  bridge.downloadContentFromMessage = async (...args) => {
    downloads += 1
    own = [{ id: a }, { id: phone }]
    return download(...args)
  }
  const now = Date.now()
  await receiveVoice('voice', a, group, { messageTimestamp: now + 1000 })
  await receive('request', phone, mention, group, now + 2000)
  assert.equal((await deliver('request')).allowed, true)
  assert.deepEqual([downloads, calls], [1, 0])
  const [source] = await bridge.getMessages({ chatId: group, sourceMessageId: 'request' })
  assert.equal(source.voiceMessageId, undefined)
})

test('a phone number shared by two members never links their voice notes', async t => {
  const phone = '33600000001@s.whatsapp.net'
  let calls = 0
  const { bridge, group, a, b, bot, configure, mention, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await configure(group, 'all')
  const now = Date.now()
  const send = (id, participantAlt, offset, message) => bridge._onMessages({ type: 'notify', messages: [{
    key: { remoteJid: group, participant: phone, participantAlt, id, fromMe: false }, messageTimestamp: now + offset, message
  }] })
  await receiveVoice('voice', phone, group, { messageTimestamp: now + 1000, participantAlt: a })
  for (const [id, alt, participants] of [
    ['other-lid', b, [{ id: a }, { id: b, phoneNumber: phone }]],
    ['other-lid-departed', b, [{ id: b, phoneNumber: phone }]],
    ['no-lid', undefined, [{ id: a }, { id: b, phoneNumber: phone }]]
  ]) {
    bridge.socket.groupMetadata = async chatId => ({ id: chatId, participants: [...participants, { id: bot }] })
    await send(id, alt, 2000, { extendedTextMessage: { text: 'question', contextInfo: mention } })
    assert.equal((await deliver(id)).allowed, true, id)
    const [source] = await bridge.getMessages({ chatId: group, sourceMessageId: id })
    assert.equal(source.voiceMessageId, undefined, id)
  }
  assert.equal(calls, 0)
})

test('a phone number listed for two current members needs the LID to designate its voice note', async t => {
  const phone = '33600000001@s.whatsapp.net'
  for (const reversed of [false, true]) {
    let calls = 0
    const { bridge, group, a, b, bot, configure, mention, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
    await configure(group, 'all')
    const rows = [{ id: a, phoneNumber: phone }, { id: b, phoneNumber: phone }]
    bridge.socket.groupMetadata = async id => ({ id, participants: [...(reversed ? rows.toReversed() : rows), { id: bot }] })
    const now = Date.now()
    await receiveVoice('voice', a, group, { messageTimestamp: now + 1000 })
    const ask = async (id, participantAlt, contextInfo = mention) => {
      await bridge._onMessages({ type: 'notify', messages: [{
        key: { remoteJid: group, participant: phone, participantAlt, id, fromMe: false },
        messageTimestamp: now + 2000, message: { extendedTextMessage: { text: 'question', contextInfo } }
      }] })
      assert.equal((await deliver(id)).allowed, true)
      const [source] = await bridge.getMessages({ chatId: group, sourceMessageId: id })
      return [source.voiceMessageId, source.voiceFromRequester]
    }
    assert.deepEqual(await ask('unknown'), [undefined, undefined])
    assert.deepEqual(await ask('other', b), [undefined, undefined])
    assert.equal(calls, 0)
    assert.deepEqual(await ask('quoted', undefined, { ...mention, stanzaId: 'voice', participant: a }), ['voice', false])
    assert.deepEqual(await ask('known', a), ['voice', true])
    assert.equal(calls, 1)
  }
})

test('an already transcribed voice note is unlinked when its owner changes before the context read', async t => {
  const phone = '33600000001@s.whatsapp.net'
  let calls = 0
  const { bridge, group, a, b, bot, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await configure(group, 'all')
  let own = [{ id: a, phoneNumber: phone }]
  bridge.socket.groupMetadata = async id => ({ id, participants: [...own, { id: b }, { id: bot }] })
  const now = Date.now()
  await receiveVoice('voice', a, group, { messageTimestamp: now + 1000 })
  await receive('first', a, mention, group, now + 2000)
  assert.equal((await deliver('first')).allowed, true)
  await receive('implicit', phone, mention, group, now + 3000)
  await receive('quoted', phone, { ...mention, stanzaId: 'voice', participant: a }, group, now + 4000)
  assert.equal((await deliver('implicit')).allowed, true)
  assert.equal((await deliver('quoted')).allowed, true)
  assert.equal(calls, 1)
  const read = async (id, limit) => (await bridge.getMessages({ chatId: group, sourceMessageId: id, limit }))[0]
  assert.equal((await read('implicit', 1)).voiceMessage.text, 'texte')

  own = [{ id: a }, { id: phone }]
  for (const limit of [1, 20]) {
    const source = await read('implicit', limit)
    assert.ok(!('voiceMessageId' in source) && !('voiceFromRequester' in source) && !('voiceMessage' in source))
  }
  const quoted = await read('quoted', 1)
  assert.deepEqual([quoted.voiceMessageId, quoted.voiceFromRequester, quoted.voiceMessage.text], ['voice', false, 'texte'])
})

test('a delayed message cannot change the voice note a request refers to', async t => {
  const { bridge, group, a, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => 'le bon vocal')
  await configure(group, 'all')
  const now = Date.now()
  await receiveVoice('voice', a, group, { messageTimestamp: now + 1000 })
  await receive('request', a, mention, group, now + 5000)
  await receiveVoice('late-voice', a, group, { messageTimestamp: now + 2000 })
  await receive('late-text', a, {}, group, now + 3000)
  assert.equal((await deliver('request')).allowed, true)
  const context = await bridge.getMessages({ chatId: group, sourceMessageId: 'request' })
  assert.equal(context[0].voiceMessageId, 'voice')
  assert.ok(context.every(message => !('_voice' in message)))
  assert.equal(context.find(message => message.id === 'voice').text, 'le bon vocal')
  assert.equal(context.find(message => message.id === 'late-voice').transcription, undefined)
})

test('each request gets one transcription attempt and a new request may try again', async t => {
  let calls = 0
  const { bridge, group, a, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => {
    if (++calls === 1) throw new Error('offline')
    return 'texte'
  })
  await configure(group, 'all')
  await receiveVoice('voice', a)
  const quote = { ...mention, stanzaId: 'voice', participant: a }
  await receive('first', a, quote)
  for (let i = 0; i < 3; i += 1) assert.equal((await deliver('first')).allowed, true)
  assert.equal(calls, 1)
  await receive('second', a, quote)
  await deliver('second')
  assert.equal(calls, 2)
  assert.equal(bridge.store.data.messages.find(message => message.id === 'voice').text, 'texte')
})

test('a transcript is published only once stored, without a second upload', async t => {
  let calls = 0
  const { bridge, owner, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await receiveVoice('voice', undefined, owner)
  const persist = t.mock.method(bridge.store, 'persist', async () => { throw new Error('disk full') })
  await assert.rejects(deliver('voice'), /disk full/)
  const [pending] = bridge.getMessages({ chatId: owner })
  assert.deepEqual([pending.text, pending.transcription, pending.replyAllowed], [null, undefined, false])
  persist.mock.restore()
  assert.equal((await deliver('voice')).event.text, 'texte')
  assert.equal(calls, 1)
})

test('ordinary audio attachments are never transcribed automatically', async t => {
  let calls = 0
  const { bridge, group, owner, a, configure, mention, receive, receiveVoice, deliver, send, sentMessages, audio } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await receiveVoice('attachment', undefined, owner, { ptt: false })
  const { allowed, event } = await deliver('attachment')
  assert.deepEqual([allowed, event.text, event.replyAllowed], [true, null, true])
  assert.deepEqual((await bridge.getMedia({ chatId: owner, messageId: 'attachment' })).data, audio)
  assert.ok(!('_ptt' in bridge.getMessages({ chatId: owner })[0]))
  await send(owner, 'attachment')
  assert.equal(sentMessages[0].options.quoted.message.audioMessage.ptt, false)

  await configure(group, 'all')
  await receiveVoice('group-attachment', a, group, { ptt: undefined })
  await receive('quoted', a, { ...mention, stanzaId: 'group-attachment', participant: a })
  await receiveVoice('group-attachment-2', a, group, { ptt: false })
  await receive('preceding', a, mention)
  for (const id of ['quoted', 'preceding']) assert.equal((await deliver(id)).allowed, true)
  assert.equal(calls, 0)
})

test('a removed delivery cancels its upload but not one another delivery still needs', async t => {
  let calls = 0
  const { bridge, events, owner, receiveVoice } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  const download = bridge.downloadContentFromMessage
  let release
  bridge.downloadContentFromMessage = async (...args) => {
    await new Promise(resolve => { release = resolve })
    return download(...args)
  }
  await receiveVoice('voice', undefined, owner)
  const event = { ...events[0], timestamp: new Date(events[0].timestamp).toISOString() }
  let live = true
  const removed = await bridge.canDeliver({ ...event }, () => live)
  await waitFor(() => release)
  const kept = await bridge.canDeliver({ ...event }, () => true)
  live = false
  release()
  await Promise.all([removed.pending, kept.pending])
  assert.equal(calls, 0)

  bridge.downloadContentFromMessage = download
  const again = await bridge.canDeliver(event, () => true)
  await again.pending
  assert.equal(await bridge.canDeliver(event), true)
  assert.equal(event.text, 'texte')
  assert.equal(calls, 1)
})

test('slow membership lookups never let a later voice note replace the requested one', async t => {
  let calls = 0
  const { bridge, events, group, owner, a, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await configure(group, 'all')
  await receiveVoice('voice', a)
  const lookup = bridge.socket.groupMetadata.bind(bridge.socket)
  let release
  bridge.socket.groupMetadata = async id => {
    bridge.socket.groupMetadata = lookup
    await new Promise(resolve => { release = resolve })
    return lookup(id)
  }
  const now = Date.now()
  const first = receive('request', a, mention, group, now + 5000)
  await waitFor(() => release)
  const second = receiveVoice('later', a, group, { messageTimestamp: now + 4000 })
  await receive('private', owner, {}, owner)
  assert.deepEqual(events.map(message => message.id), ['private'])
  release()
  await Promise.all([first, second])
  assert.deepEqual(events.map(message => message.id), ['private', 'request'])
  assert.equal((await deliver('request')).allowed, true)
  assert.equal(calls, 1)
  assert.equal((await bridge.getMessages({ chatId: group, sourceMessageId: 'request' }))[0].voiceMessageId, 'voice')
  await waitFor(() => bridge.incomingQueues.size === 0)
})

test('an owner voice note without a delivery stays readable and answerable', async t => {
  let calls = 0
  const { bridge, owner, receiveVoice, send, audio } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  const { connectWhatsAppEvents } = await import('./server.mjs')
  let queued = 0
  connectWhatsAppEvents(bridge, { publish: async () => {
    if (queued === null) throw new Error('disk full')
    return { queued }
  } }, silentLogger)
  const read = id => bridge.getMessages({ chatId: owner }).find(message => message.id === id)
  await receiveVoice('unqueued', undefined, owner)
  await waitFor(() => read('unqueued').replyAllowed)
  assert.deepEqual([read('unqueued').text, read('unqueued').mediaType], [null, 'audio'])
  assert.deepEqual((await bridge.getMedia({ chatId: owner, messageId: 'unqueued' })).data, audio)
  await send(owner, 'unqueued')

  queued = 1
  await receiveVoice('queued', undefined, owner)
  queued = null
  await receiveVoice('unpublished', undefined, owner)
  await new Promise(resolve => setImmediate(resolve))
  for (const id of ['queued', 'unpublished']) {
    assert.equal(read(id).replyAllowed, false)
    await assert.rejects(send(owner, id), /still being transcribed/)
  }
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 5 * 60_000 + 1)
  for (const id of ['queued', 'unpublished']) assert.equal(read(id).replyAllowed, true)
  assert.equal(calls, 0)
})

test('membership failures before the upload keep the group request within its retry window', async t => {
  const { EventSubscriptions } = await import('./events.mjs')
  const { connectWhatsAppEvents } = await import('./server.mjs')
  let calls = 0
  const { bridge, group, a, configure, mention, receive, receiveVoice } = await voiceFixture(t, async () => { calls += 1; return 'texte' })
  await configure(group, 'all')
  const dir = await mkdtemp(join(tmpdir(), 'dot-voice-retry-'))
  const deliveries = []
  const queue = new EventSubscriptions({
    dataDir: dir, exactChatOnly: true, retryBaseMs: 1, logger: silentLogger,
    canDeliver: (event, isLive) => bridge.canDeliver(event, isLive),
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async request => {
      const body = JSON.parse(request.body)
      if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
      deliveries.push(body.data.id)
      return { status: 204, body: '' }
    }
  })
  t.after(async () => {
    await queue.stop()
    await rm(dir, { recursive: true, force: true })
  })
  await queue.start()
  await queue.subscribe({
    name: 'whatsapp.message_received', arguments: { chatIds: [group] },
    delivery: { mode: 'webhook', url: 'https://hooks.example.test/events', secret: 'whsec_' + Buffer.alloc(32, 251).toString('base64') }
  }, 'owner')
  await receiveVoice('voice', a)
  connectWhatsAppEvents(bridge, queue, silentLogger)

  // The socket drops during each download and is back for the next first check.
  const lookup = bridge.socket.groupMetadata.bind(bridge.socket)
  const download = bridge.downloadContentFromMessage
  let downloads = 0
  let offline = false
  bridge.downloadContentFromMessage = async (...args) => {
    offline = ++downloads <= 7
    return download(...args)
  }
  bridge.socket.groupMetadata = async id => {
    if (!offline) return lookup(id)
    offline = false
    throw new Error('Connection lost')
  }
  await receive('request', a, mention)
  await receive('later', a, mention)
  await waitFor(() => downloads === 3)
  assert.equal(queue.queue[0].attempts, 0)
  assert.ok(Number.isFinite(queue.queue[0].checkUntil))
  await waitFor(() => deliveries.length === 2)
  assert.deepEqual(deliveries, ['request', 'later'])
  assert.equal(downloads, 8)
  assert.equal(calls, 1)
  assert.equal(queue.health.failedDeliveries, 0)
})

test('group history stops at the source even with a newer cursor', async t => {
  const { bridge, group, a, receive, configure, mention } = await conversationFixture(t)
  await configure(group, 'selected', [a])
  const now = Date.now()
  await receive('first', a, {}, group, now + 1000)
  await receive('source', a, mention, group, now + 2000)
  await receive('later', a, {}, group, now + 3000)
  await receive('latest', a, {}, group, now + 4000)
  const read = (before, limit) => bridge.getMessages({ chatId: group, sourceMessageId: 'source', before, limit })
  assert.deepEqual((await read(undefined, 2)).map(m => m.id), ['source', 'first'])
  assert.deepEqual((await read('latest', 1)).map(m => [m.id, m.replyAllowed]), [['source', true]])
  assert.deepEqual((await read('source', 1)).map(m => m.id), ['first'])
})

test('access revoked while the voice choice is being stored prevents delivery', async t => {
  let calls = 0
  const { bridge, group, a, configure, mention, receive, receiveVoice, events } = await voiceFixture(t, async () => `vocal ${++calls}`)
  await configure(group, 'all')
  const now = Date.now()
  await receiveVoice('voice', a, group, { messageTimestamp: now + 1000 })
  await receive('request', a, mention, group, now + 2000)
  const source = events.find(message => message.id === 'request')
  const event = { ...source, timestamp: new Date(source.timestamp).toISOString() }
  const first = await bridge.canDeliver(event)
  await first.pending
  assert.equal(await bridge.canDeliver(event), true)

  const policy = bridge.accessPolicy
  for (const revoke of [
    () => { bridge.accessPolicy = { ...policy, autoReplyEnabled: false } },
    () => { bridge.accessPolicy = { ...policy, conversations: new Map() } }
  ]) {
    let release
    const blocked = new Promise(resolve => { release = resolve })
    let waiting
    const reached = new Promise(resolve => { waiting = resolve })
    const settle = bridge._settleVoice
    bridge._settleVoice = async function (...args) {
      waiting()
      await blocked
      return settle.apply(this, args)
    }
    const verdict = bridge.canDeliver({ ...event })
    await reached
    revoke()
    release()
    assert.equal(await verdict, false)
    bridge._settleVoice = settle
    bridge.accessPolicy = policy
  }
  assert.equal(await bridge.canDeliver({ ...event }), true)
  assert.equal(calls, 1)
})

test('a voice note outside the page stays apart so paging skips nothing', async t => {
  const { bridge, group, a, configure, mention, receive, receiveVoice, deliver } = await voiceFixture(t, async () => 'le vocal')
  await configure(group, 'all')
  const now = Date.now()
  await receiveVoice('voice', a, group, { messageTimestamp: now + 1000 })
  await receive('b', a, {}, group, now + 2000)
  await receive('a', a, {}, group, now + 3000)
  await receive('request', a, mention, group, now + 4000)
  assert.equal((await deliver('request')).allowed, true)
  const read = (limit, before) => bridge.getMessages({ chatId: group, sourceMessageId: 'request', limit, before })

  const first = await read(2)
  assert.deepEqual(first.map(m => m.id), ['request', 'a'])
  assert.equal(first[0].voiceMessageId, 'voice')
  assert.deepEqual([first[0].voiceMessage.id, first[0].voiceMessage.text, first[0].voiceMessage.replyAllowed], ['voice', 'le vocal', false])
  assert.ok(!Object.keys(first[0].voiceMessage).some(key => key.startsWith('_')))
  assert.deepEqual((await read(2, first.at(-1).id)).map(m => m.id), ['b', 'voice'])
  const whole = await read(20)
  assert.deepEqual(whole.slice(0, 4).map(m => m.id), ['request', 'a', 'b', 'voice'])
  assert.equal(whole[0].voiceMessage, undefined)
})
