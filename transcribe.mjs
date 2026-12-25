import { setTimeout as delay } from "node:timers/promises";

// The EU region keeps audio in the EU and never uses it for model training.
const API = "https://api.eu.assemblyai.com/v2";
const MODELS = ["assemblyai-stt-3-7", "universal-2"];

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

export function createTranscriber({ apiKey, logger = console, fetch: request = fetch, timeoutMs = 45_000, pollMs = 1_000 }) {
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new TypeError("apiKey is required");

  async function call(path, { signal, method = "GET", body, contentType }) {
    const response = await request(`${API}${path}`, {
      method,
      body,
      signal,
      redirect: "error",
      headers: { authorization: apiKey.trim(), ...(contentType ? { "content-type": contentType } : {}) },
    });
    if (!response.ok) throw transcriptionError(`Transcription service returned ${response.status}`);
    return response.json();
  }

  return async function transcribe(audio) {
    const signal = AbortSignal.timeout(timeoutMs);
    let id;
    let uploaded = false;
    try {
      const { upload_url: audioUrl } = await call("/upload", {
        signal, method: "POST", body: audio, contentType: "application/octet-stream",
      });
      uploaded = true;
      if (typeof audioUrl !== "string") throw transcriptionError("Transcription upload failed");
      let job = await call("/transcript", {
        signal,
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ audio_url: audioUrl, speech_models: MODELS, language_detection: true }),
      });
      if (typeof job.id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(job.id)) throw transcriptionError("Transcription was not created");
      id = job.id;
      while (job.status === "queued" || job.status === "processing") {
        await delay(pollMs, undefined, { signal });
        job = await call(`/transcript/${id}`, { signal });
      }
      if (job.status !== "completed" || typeof job.text !== "string" || !job.text.trim()) {
        throw transcriptionError("Transcription produced no text");
      }
      return job.text.trim();
    } finally {
      // Deleting the transcript also deletes the uploaded audio. A failure keeps
      // the transcript usable but leaves the provider's normal retention in place.
      try {
        if (id) await call(`/transcript/${id}`, { signal: AbortSignal.timeout(5_000), method: "DELETE" });
        else if (uploaded) throw transcriptionError("No transcript to delete");
      } catch (error) {
        logger.warn?.({ errorName: error?.name }, "Voice note cleanup failed; AssemblyAI retention applies");
      }
    }
  };
}
