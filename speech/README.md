# Local spoken updates

`speakLocally(engine, text, persona.speech, signal)` resolves the persona's
`voice_id` and passes the text and synthesis options to an injected
`LocalSpeechEngine`. A pack can choose one of these original synthetic presets.

| `voice_id` | FormantTTS base pitch |
| --- | ---: |
| `formant-low` | 94 Hz |
| `formant-steady` | 118 Hz |
| `formant-bright` | 156 Hz |

The persona's pace maps directly to FormantTTS `rate`. The inclusive
range is 0.5 to 2, with 1 at normal speed. The English front end divides
segment durations by that multiplier. An unknown voice ID or invalid
pace rejects before invoking the engine.

The caller owns the `AbortController`. An already aborted signal rejects
before playback. The engine must honor the signal through synthesis and
playback, stop the active source on abort, release its listener when settled,
and reject with the abort reason. The promise fulfills when playback finishes.
An unavailable local engine must reject. Keep text and audio on device,
including on failure. The caller controls opt-in and pauses speech while
the voice prompter is listening.

## Engine and voice provenance

The selected engine is [FormantTTS at revision 87261ce](https://github.com/PrakharSaxena24/formant-tts/tree/87261ce6f322048903d17b1064a2605f9ea7aa37).
Upstream declares the **MIT License** in its [package metadata](https://github.com/PrakharSaxena24/formant-tts/blob/87261ce6f322048903d17b1064a2605f9ea7aa37/package.json)
and [README license section](https://github.com/PrakharSaxena24/formant-tts/blob/87261ce6f322048903d17b1064a2605f9ea7aa37/README.md#licence).
There is no standalone license file at this revision. Verify the notice
requirements when requesting separate approval to bring the engine into WizPlugins.

The three presets are WizPlugins pitch choices over the same
[local formant synthesizer](https://github.com/PrakharSaxena24/formant-tts/blob/87261ce6f322048903d17b1064a2605f9ea7aa37/tts.js).
It generates PCM samples from a glottal pulse, shaped noise and resonators.
The presets use no recordings, named speakers, character likenesses or
trained voice models.

This seam adds no engine dependency or playback wiring. Run the fake-engine
proof from the repository root with `node --test speech/engine.test.ts`.
It intercepts `fetch` before any network traffic and verifies that a planted
attempt fails the proof even when the fake catches the exception.
