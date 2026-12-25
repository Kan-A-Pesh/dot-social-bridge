import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranscriber, voiceSeconds } from "./transcribe.mjs";
import { oggPage as page, opusHead, opusIntro, opusTags, voiceNote } from "./voice-fixture.mjs";

function service({ results = [{ status: "completed", text: " Bonjour " }], uploadStatus = 200, onPoll } = {}) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, ...options });
    options.signal.throwIfAborted();
    if (url.endsWith("/upload")) return Response.json({ upload_url: "https://cdn.example/audio" }, { status: uploadStatus });
    if (options.method === "POST") return Response.json({ id: "job-1", status: "queued" });
    if (options.method === "DELETE") return Response.json({ id: "job-1" });
    onPoll?.();
    return Response.json({ id: "job-1", ...(results.length > 1 ? results.shift() : results[0]) });
  };
  return { calls, fetch };
}

test("transcribes through the EU service and deletes the remote copy", async () => {
  const { calls, fetch } = service({ results: [{ status: "processing" }, { status: "completed", text: " Bonjour " }] });
  const audio = Buffer.from("OggS-audio");
  assert.equal(await createTranscriber({ apiKey: "key", fetch, pollMs: 1 })(audio), "Bonjour");
  assert.deepEqual(calls.map(({ method, url }) => `${method} ${url}`), [
    "POST https://api.eu.assemblyai.com/v2/upload",
    "POST https://api.eu.assemblyai.com/v2/transcript",
    "GET https://api.eu.assemblyai.com/v2/transcript/job-1",
    "GET https://api.eu.assemblyai.com/v2/transcript/job-1",
    "DELETE https://api.eu.assemblyai.com/v2/transcript/job-1",
  ]);
  assert.equal(calls[0].body, audio);
  assert.ok(calls.every((call) => call.headers.authorization === "key" && call.redirect === "error"));
  assert.deepEqual(JSON.parse(calls[1].body), {
    audio_url: "https://cdn.example/audio", speech_models: ["assemblyai-stt-3-7", "universal-2"], language_detection: true,
  });
});

test("rejects failed or silent transcripts and still deletes them", async () => {
  for (const result of [{ status: "error", error: "private detail" }, { status: "completed", text: "  " }, { status: "completed", text: null }]) {
    const { calls, fetch } = service({ results: [result] });
    await assert.rejects(createTranscriber({ apiKey: "key", fetch, pollMs: 1 })(Buffer.from("x")), { code: "ETRANSCRIBE", message: "Transcription produced no text" });
    assert.equal(calls.at(-1).method, "DELETE");
  }
});

test("stops on a rejected key or timeout", async () => {
  const denied = service({ uploadStatus: 401 });
  await assert.rejects(createTranscriber({ apiKey: "key", fetch: denied.fetch })(Buffer.from("x")), /returned 401/);
  assert.equal(denied.calls.length, 1);

  const slow = service({ results: [{ status: "processing" }] });
  await assert.rejects(createTranscriber({ apiKey: "key", fetch: slow.fetch, pollMs: 1, timeoutMs: 30 })(Buffer.from("x")));
  assert.equal(slow.calls.at(-1).method, "DELETE");
  assert.throws(() => createTranscriber({ apiKey: " " }), /apiKey/);
});

test("reports a failed remote cleanup without losing the transcript", async () => {
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args) };
  const kept = service();
  const failing = (matches) => async (url, options) => matches(url, options)
    ? Response.json({ error: "private detail" }, { status: 500 })
    : kept.fetch(url, options);
  const options = { apiKey: "secret-key", logger, pollMs: 1 };
  assert.equal(await createTranscriber({ ...options, fetch: failing((_url, { method }) => method === "DELETE") })(Buffer.from("x")), "Bonjour");
  assert.equal(warnings.length, 1);
  // The audio is uploaded but no transcript exists to delete it with.
  await assert.rejects(createTranscriber({ ...options, fetch: failing((url) => url.endsWith("/transcript")) })(Buffer.from("x")), /returned 500/);
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(JSON.stringify(warnings), /secret-key|job-1|private detail|cdn\.example/);
  await createTranscriber({ ...options, fetch: kept.fetch })(Buffer.from("x"));
  assert.equal(warnings.length, 2);
});

test("measures Ogg Opus audio from its packets", () => {
  const seconds = (...pages) => voiceSeconds(Buffer.concat([...opusIntro, ...pages]));
  // 20 ms, 2 x 20 ms, then 2 x 60 ms.
  assert.equal(seconds(page([Buffer.from([0x48]), Buffer.from([0x49]), Buffer.from([0x1b, 2])])), 0.18);
  // One 300-byte packet continued on the next page counts once.
  const long = Buffer.alloc(300, 0x48);
  const continued = [page([long.subarray(0, 255)]), page([long.subarray(255)], { flags: 1 })];
  assert.equal(seconds(...continued), 0.02);

  const valid = page([Buffer.from([0x48])]);
  assert.equal(seconds(), null);
  assert.equal(seconds(valid.subarray(0, -1)), null);
  assert.equal(seconds(page([Buffer.from([0x48])], { serial: 2 })), null);
  assert.equal(seconds(page([Buffer.alloc(0)])), null);
  assert.equal(seconds(page([Buffer.from([0x4b])])), null);
  assert.equal(seconds(page([Buffer.from([0x4b, 7])])), null);
  assert.equal(seconds(continued[0]), null);
  assert.equal(seconds(continued[0], page([long.subarray(255)])), null);
  assert.equal(seconds(...opusIntro, valid), null);
  assert.equal(voiceSeconds(valid), null);
  assert.equal(voiceSeconds(Buffer.from("ID3 audio")), null);
  assert.equal(voiceSeconds(Buffer.alloc(0)), null);
});

test("requires complete Opus headers and valid page checksums", () => {
  const audio = page([Buffer.from([0x48])]);
  const file = (head, tags) => voiceSeconds(Buffer.concat([page([head], { flags: 2 }), page([tags]), audio]));
  const patched = (source, index, value) => { const copy = Buffer.from(source); copy[index] = value; return copy; };
  assert.equal(file(opusHead, opusTags), 0.02);
  assert.equal(file(opusHead.subarray(0, 8), opusTags), null);
  assert.equal(file(patched(opusHead, 8, 0x10), opusTags), null);
  assert.equal(file(patched(opusHead, 9, 0), opusTags), null);
  assert.equal(file(patched(opusHead, 18, 1), opusTags), null);
  assert.equal(file(opusHead, opusTags.subarray(0, 8)), null);
  assert.equal(file(opusHead, patched(opusTags, 8, 1)), null);

  const note = voiceNote(1);
  assert.equal(voiceSeconds(note), 1);
  for (const index of [22, 26 + 30, note.length - 1]) assert.equal(voiceSeconds(patched(note, index, note[index] ^ 1)), null);
});

test("accepts a voice note produced by a real Opus encoder", () => {
  // 0.3 s of speech encoded by libopus through ffmpeg.
  const recording = Buffer.from("T2dnUwACAAAAAAAAAAAAAAAAAAAAAENewaEBE09wdXNIZWFkAQE4AcBdAAAAAABPZ2dTAAAAAAAAAAAAAAAAAAABAAAASZW+VAEuT3B1c1RhZ3MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MABHg5AAAAAAAAAAAAAAIAAADpdejpECAwHBokJR8YFCIZHR4eHBdIgDCX8EH7XS58+reCpBXO4kSBnJxi3mM5u3mACU9CSEib95262ci/8i3IIUteXhp33ExKp2AI+ZwGhfutS3c5YD+EgcBxM9x1CnZpKQ/p2EiboxJWOJGvx8bCxrEmCzVGMOwHRy4Vh6y8K4xIm9NoCTtg+iulJ6iF4cmLnL6EsJ0mtpsHTkiyrIXFWPFRSQ9pugwDbczfVPuPHMyYHEzHBIN0JH+LMUvxp0i1E4HB7PyBxNYf2hXS4a9qhUNm+x6Df63lM69+GgAPQHvAyMBItTiJ2fqdx/iflEocUDH8qOfpEfF5O3NuGK7iFBVgSLX6XzfNUVITn97cUEjoGjXDeTx7l0LQSLXnp4XhfRf/KSfh9OsgP+z1ac5Isw/SGdT7OnjA81WYrErcT8PC9Mmmh7Ejs2oWar3swvhASKkG2gX5U7c8Zs/jxtfvyj0+hMj30syxPEimJ8JtkxDEdJ3ZajhuGHleuf5uSjEFZ7EAFn5rSKPQO/iPcUpMJ/kTEajqTIhJ8iOuJABjSrKzMlaMSL6U6s41L7aWB/8spqG/NdnYfhcEmty5nIq5/pvsSL+QAPVF3iBKwxrQVbMiEpBcjOok6RUFFe5eKEgGcwAAF++RRrQyqKtUDQKevSdeiSe/", "base64");
  const seconds = voiceSeconds(recording);
  assert.ok(seconds >= 0.3 && seconds <= 0.34, String(seconds));
});
