import { createGateway, transcribe } from "ai";

const MODEL = "microsoft/mai-transcribe-2.5";
// The request fails rather than reach a provider that keeps or trains on audio.
const PRIVACY = { zeroDataRetention: true, disallowPromptTraining: true };

function transcriptionError(message) {
  return Object.assign(new Error(message), { code: "ETRANSCRIBE" });
}

const OGG_CRC = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value << 24;
  for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  return crc >>> 0;
});

function validOggChecksum(page) {
  let crc = 0;
  for (let i = 0; i < page.length; i += 1) {
    crc = (crc << 8) ^ OGG_CRC[(crc >>> 24) ^ (i >= 22 && i < 26 ? 0 : page[i])];
  }
  return crc >>> 0 === page.readUInt32LE(22);
}

// The two mandatory Opus headers (RFC 7845, section 5), mono or stereo.
function validOpusHeader(index, start, length) {
  if (index === 0) {
    return length === 19 && start.toString("latin1", 0, 8) === "OpusHead" && start[8] >> 4 === 0
      && (start[9] === 1 || start[9] === 2) && start[18] === 0;
  }
  return length >= 16 && start.toString("latin1", 0, 8) === "OpusTags" && start.readUInt32LE(8) <= length - 16;
}

// Real duration of an Ogg Opus voice note, from its packets rather than from
// sender-declared metadata. Returns null for any other or malformed content.
// A missing end-of-stream flag is tolerated: some recorders omit it, and the
// download already checks the file hash while this measures all uploaded audio.
export function voiceSeconds(data) {
  let offset = 0;
  let serial;
  let packets = 0;
  let milliseconds = 0;
  let start = Buffer.alloc(0);
  let length = 0;
  let open = false;
  while (offset < data.length) {
    if (offset + 27 > data.length || data.toString("latin1", offset, offset + 4) !== "OggS" || data[offset + 4] !== 0) return null;
    const flags = data[offset + 5];
    // Bit 0 continues a packet, bit 1 marks the first page of the only stream.
    if (Boolean(flags & 1) !== open || Boolean(flags & 2) !== (offset === 0)) return null;
    serial ??= data.readUInt32LE(offset + 14);
    if (data.readUInt32LE(offset + 14) !== serial) return null;
    const table = offset + 27;
    let body = table + data[offset + 26];
    if (body > data.length) return null;
    for (const size of data.subarray(table, body)) {
      if (body + size > data.length) return null;
      if (!open) start = data.subarray(body, body + Math.min(size, 19));
      length += size;
      body += size;
      open = size === 255;
      if (open) continue;
      if (packets < 2) {
        if (!validOpusHeader(packets, start, length)) return null;
      } else {
        const duration = opusPacketMs(start);
        if (duration === null) return null;
        milliseconds += duration;
      }
      packets += 1;
      length = 0;
    }
    if (!validOggChecksum(data.subarray(offset, body))) return null;
    offset = body;
  }
  return milliseconds > 0 && !open ? milliseconds / 1000 : null;
}

// RFC 6716, section 3.1: frame duration and frame count of one packet.
function opusPacketMs(packet) {
  if (packet.length === 0) return null;
  const config = packet[0] >> 3;
  const frame = config < 12 ? [10, 20, 40, 60][config & 3]
    : config < 16 ? [10, 20][config & 1]
      : [2.5, 5, 10, 20][config & 3];
  const code = packet[0] & 3;
  if (code < 3) return frame * (code === 0 ? 1 : 2);
  const frames = packet.length > 1 ? packet[1] & 63 : 0;
  // A packet never holds more than 120 ms.
  return frames > 0 && frame * frames <= 120 ? frame * frames : null;
}

export function createTranscriber({ apiKey, fetch: request = fetch, timeoutMs = 45_000 }) {
  // The key is optional: without a usable one, voice notes stay untranscribed.
  if (!apiKey?.trim()) return null;
  const gateway = createGateway({
    apiKey: apiKey.trim(),
    fetch: (url, options) => request(url, { ...options, redirect: "error" }),
  });

  return async function transcribeVoice(audio) {
    let text;
    try {
      ({ text } = await transcribe({
        model: gateway.transcriptionModel(MODEL),
        audio,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(timeoutMs),
        providerOptions: { gateway: PRIVACY },
      }));
    } catch (error) {
      // SDK errors can carry the request and the response: keep only the status.
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : undefined;
      throw Object.assign(transcriptionError("Transcription request failed"), { statusCode });
    }
    if (typeof text !== "string" || !text.trim()) throw transcriptionError("Transcription produced no text");
    return text.trim();
  };
}
