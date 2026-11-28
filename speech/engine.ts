export interface PersonaSpeech {
  voice_id: string;
  pace: number;
}

export interface LocalSpeechRequest {
  text: string;
  pitch: number;
  rate: number;
}

export interface LocalSpeechEngine {
  speak(request: LocalSpeechRequest, signal: AbortSignal): Promise<void>;
}

const voicePitches = new Map([
  ["formant-low", 94],
  ["formant-steady", 118],
  ["formant-bright", 156],
]);

export async function speakLocally(
  engine: LocalSpeechEngine,
  text: string,
  speech: PersonaSpeech,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const pitch = voicePitches.get(speech.voice_id);
  if (pitch === undefined) throw new RangeError("Unknown local speech voice");

  const rate = speech.pace;
  if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) {
    throw new RangeError("Invalid local speech pace");
  }

  await engine.speak({ text, pitch, rate }, signal);
}
