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

export async function speakLocally(
  _engine: LocalSpeechEngine,
  _text: string,
  _speech: PersonaSpeech,
  _signal: AbortSignal,
): Promise<void> {}
