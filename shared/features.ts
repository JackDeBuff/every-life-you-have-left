/**
 * Feature switches shared by the Worker and the UI.
 *
 * VOICE_ENABLED: read-aloud (text to speech) and hold-to-talk (speech to text). Both ran on Google
 * Cloud speech models. They are off since the app moved to Claude (Dec 2026), which has neither:
 * the buttons are hidden and /api/tts and /api/transcribe answer 503 "voice_off". To bring voice
 * back, wire a provider into worker/media.ts and set this to true.
 */
export const VOICE_ENABLED: boolean = false;
