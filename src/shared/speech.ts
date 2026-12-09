/** Plan 46: voice input. Speech-to-text runs in the relay-speech container (whisper.cpp). */

/** What the client sends: 16 kHz, mono, 16-bit PCM WAV. */
export const SPEECH_SAMPLE_RATE = 16_000;
/** Longest clip the relay accepts (2 minutes, about 3.8 MB of WAV). */
export const SPEECH_MAX_SECONDS = 120;
export const SPEECH_MAX_WAV_BYTES = 44 + SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE * 2;

/** Languages offered in the picker. "auto" lets Whisper detect it (slower: one extra pass). */
export const SPEECH_LANGUAGES = [
  { code: "en", name: "English" },
  { code: "vi", name: "Vietnamese" },
  { code: "auto", name: "Auto-detect" },
  { code: "zh", name: "Chinese" },
  { code: "ja", name: "Japanese" },
  { code: "ko", name: "Korean" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "es", name: "Spanish" }
] as const;

export type SpeechLanguage = (typeof SPEECH_LANGUAGES)[number]["code"];

export const DEFAULT_SPEECH_LANGUAGE: SpeechLanguage = "en";

export function isSpeechLanguage(value: unknown): value is SpeechLanguage {
  return typeof value === "string" && SPEECH_LANGUAGES.some((entry) => entry.code === value);
}

export interface SpeechStatusResponse {
  /** True when the relay-speech socket is up. The mic button is hidden otherwise. */
  available: boolean;
}

export interface TranscribeResponse {
  text: string;
  /** ISO 639-1 code of the language Whisper used (the detected one for "auto"), if known. */
  language: string | null;
  /** Length of the clip in seconds. */
  durationSec: number;
}
