import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { createTranscriber, voiceSeconds } from "./transcribe.mjs";
import { oggPage as page, opusHead, opusIntro, opusTags, voiceNote } from "./voice-fixture.mjs";

function service(reply = () => Response.json({ text: " Bonjour " })) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url: String(url), ...options });
    return reply(options);
  };
  return { calls, fetch };
}

test("transcribes through the AI Gateway without retention or training", async () => {
  const { calls, fetch } = service();
  const audio = voiceNote(1);
  assert.equal(await createTranscriber({ apiKey: " key ", fetch })(audio), "Bonjour");
  assert.equal(calls.length, 1);
  const [{ url, method, headers, body, redirect }] = calls;
  assert.equal(new URL(url).origin, "https://ai-gateway.vercel.sh");
  assert.equal(method, "POST");
  assert.equal(redirect, "error");
  const sent = new Headers(headers);
  assert.equal(sent.get("authorization"), "Bearer key");
  assert.equal(sent.get("ai-model-id"), "microsoft/mai-transcribe-2.5");
  const payload = JSON.parse(body);
  assert.equal(payload.audio, audio.toString("base64"));
  assert.equal(payload.mediaType, "audio/ogg");
  assert.deepEqual(payload.providerOptions, { gateway: { zeroDataRetention: true, disallowPromptTraining: true } });
});

test("rejects silent transcripts", async () => {
  for (const text of ["", "  "]) {
    const { calls, fetch } = service(() => Response.json({ text }));
    await assert.rejects(createTranscriber({ apiKey: "key", fetch })(voiceNote(1)), { code: "ETRANSCRIBE" });
    assert.equal(calls.length, 1);
  }
});

test("tries once and keeps private details out of errors", async () => {
  for (const status of [401, 403, 429, 500]) {
    const { calls, fetch } = service(() => Response.json({ error: { message: "private detail", type: "x" } }, { status }));
    await assert.rejects(createTranscriber({ apiKey: "secret-key", fetch })(voiceNote(1)), (error) => {
      assert.equal(error.code, "ETRANSCRIBE");
      assert.equal(error.message, "Transcription request failed");
      assert.equal(error.statusCode, status);
      assert.doesNotMatch(inspect(error, { depth: null }), /secret-key|private detail|T2dnUw/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test("stays off without a usable key", () => {
  for (const apiKey of [undefined, "", " "]) assert.equal(createTranscriber({ apiKey }), null);
});

test("stops when the service does not answer in time", async () => {
  const { calls, fetch } = service(({ signal }) => new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("signal ignored")), 5_000);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); });
  }));
  const started = Date.now();
  await assert.rejects(createTranscriber({ apiKey: "key", fetch, timeoutMs: 30 })(voiceNote(1)), { code: "ETRANSCRIBE" });
  assert.ok(Date.now() - started < 4_000);
  assert.equal(calls.length, 1);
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
