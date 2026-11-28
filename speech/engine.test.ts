import assert from "node:assert/strict";
import { test } from "node:test";
import { speakLocally, type LocalSpeechEngine, type LocalSpeechRequest } from "./engine.ts";

const text = "Synthetic update: two checks passed.";
const speech = { voice_id: "formant-steady", pace: 1 };
const cases = [
  ["formant-low", 0.5],
  ["formant-steady", 1],
  ["formant-bright", 2],
] as const;

test("maps each registered voice and passes the persona pace as a rate multiplier", async () => {
  const requests: LocalSpeechRequest[] = [];
  const engine: LocalSpeechEngine = {
    async speak(request) { requests.push(request); },
  };
  for (const [voice_id, pace] of cases) {
    await speakLocally(engine, text, { voice_id, pace }, new AbortController().signal);
  }
  assert.deepEqual(requests, [
    { text, pitch: 94, rate: 0.5 },
    { text, pitch: 118, rate: 1 },
    { text, pitch: 156, rate: 2 },
  ]);
});

test("refuses unregistered voices and invalid rates before starting the engine", async () => {
  let starts = 0;
  const engine: LocalSpeechEngine = { async speak() { starts++; } };
  const { signal } = new AbortController();
  for (const voice_id of ["missing", "__proto__", "constructor", "https://example.invalid/voice"]) {
    await assert.rejects(speakLocally(engine, text, { ...speech, voice_id }, signal), {
      message: "Unknown local speech voice",
    });
  }
  for (const pace of [0.49, 2.01, NaN, Infinity]) {
    await assert.rejects(speakLocally(engine, text, { ...speech, pace }, signal), {
      message: "Invalid local speech pace",
    });
  }
  assert.equal(starts, 0);
});

test("skips pre-aborted playback and forwards cancellation during playback", async () => {
  const reason = new DOMException("Synthetic cancellation", "AbortError");
  const controller = new AbortController();
  let starts = 0;
  const engine: LocalSpeechEngine = {
    speak(_request, signal) {
      starts++;
      assert.equal(signal, controller.signal);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
  await assert.rejects(speakLocally(engine, text, speech, AbortSignal.abort(reason)), reason);
  assert.equal(starts, 0);
  const playback = speakLocally(engine, text, speech, controller.signal);
  assert.equal(starts, 1);
  controller.abort(reason);
  await assert.rejects(playback, (error) => error === reason);
});

test("the local playback proof detects a fetch attempt even when the engine catches it", async (t) => {
  const fetchTrap = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Synthetic fetch blocked");
  });
  async function proveLocal(engine: LocalSpeechEngine) {
    fetchTrap.mock.resetCalls();
    await speakLocally(engine, text, speech, new AbortController().signal);
    assert.equal(fetchTrap.mock.callCount(), 0, "Speech attempted a fetch");
  }

  await proveLocal({ async speak() {} });
  await assert.rejects(proveLocal({
    async speak() {
      await fetch("https://example.invalid/speech").catch(() => undefined);
    },
  }), { code: "ERR_ASSERTION", message: /^Speech attempted a fetch\b/ });
});
