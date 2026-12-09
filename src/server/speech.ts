import fs from "node:fs";
import http from "node:http";
import { randomBytes } from "node:crypto";
import {
  SPEECH_MAX_SECONDS,
  SPEECH_SAMPLE_RATE,
  type SpeechLanguage,
  type TranscribeResponse
} from "../shared/speech.js";

/**
 * Plan 46: speech-to-text through the relay-speech container. whisper.cpp's server listens on a
 * Unix socket in a volume shared with the relay; the speech container itself has no network.
 */
export interface SpeechConfig {
  /** Path of whisper-server's Unix socket. */
  socketPath: string;
  /** Per-request limit; a 2-minute clip takes ~15 s on 3 Ampere cores. */
  timeoutMs: number;
}

export const DEFAULT_SPEECH_TIMEOUT_MS = 90_000;

export class SpeechError extends Error {
  constructor(
    readonly code: "bad_audio" | "unavailable" | "timeout" | "failed",
    message: string,
    readonly status: 400 | 413 | 503 | 504 | 502
  ) {
    super(message);
    this.name = "SpeechError";
  }
}

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSec: number;
}

/** Reads the header of the 16 kHz mono 16-bit PCM WAV the client makes; anything else is refused. */
export function parseSpeechWav(buffer: Buffer): WavInfo {
  if (
    buffer.length < 44 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new SpeechError("bad_audio", "Audio must be a WAV file", 400);
  }
  let offset = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bitsPerSample: number } | null =
    null;
  let dataBytes: number | null = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= buffer.length) {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14)
      };
    } else if (id === "data") {
      dataBytes = Math.min(size, buffer.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || dataBytes === null) {
    throw new SpeechError("bad_audio", "WAV file has no audio data", 400);
  }
  if (
    fmt.format !== 1 ||
    fmt.channels !== 1 ||
    fmt.sampleRate !== SPEECH_SAMPLE_RATE ||
    fmt.bitsPerSample !== 16
  ) {
    throw new SpeechError("bad_audio", "Audio must be 16 kHz mono 16-bit PCM", 400);
  }
  const durationSec = dataBytes / (SPEECH_SAMPLE_RATE * 2);
  if (durationSec > SPEECH_MAX_SECONDS + 1) {
    throw new SpeechError(
      "bad_audio",
      `Recording is longer than ${SPEECH_MAX_SECONDS / 60} minutes`,
      413
    );
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, bitsPerSample: 16, durationSec };
}

/**
 * Whisper's encoder always works on a 30 s window (1500 frames, 50 per second). A short clip
 * only needs the frames it fills, which makes a 10 s clip about 3x faster. Clips near 30 s or
 * longer use the full window (0).
 */
export function audioContextFor(durationSec: number): number {
  const frames = Math.ceil(durationSec * 50 * 1.1) + 64;
  return frames >= 1400 ? 0 : Math.max(256, frames);
}

/** Whisper's language names (verbose_json "language") to ISO 639-1. */
const WHISPER_LANGUAGE_CODES: Record<string, string> = {
  english: "en",
  vietnamese: "vi",
  chinese: "zh",
  japanese: "ja",
  korean: "ko",
  french: "fr",
  german: "de",
  spanish: "es",
  italian: "it",
  portuguese: "pt",
  russian: "ru",
  dutch: "nl",
  thai: "th",
  indonesian: "id",
  hindi: "hi",
  arabic: "ar"
};

function languageCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  const lower = raw.toLowerCase();
  if (/^[a-z]{2}$/.test(lower)) {
    return lower;
  }
  return WHISPER_LANGUAGE_CODES[lower] ?? null;
}

/** Drops Whisper's non-speech markers ("[BLANK_AUDIO]", "(music)", "[Music]"…) and extra spaces. */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[[^\]]{1,40}\]/g, " ")
    .replace(/\((?:music|silence|applause|laughter|noise|inaudible|blank_audio)[^)]{0,20}\)/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

function multipartBody(
  fields: Record<string, string>,
  file: Buffer
): { body: Buffer; contentType: string } {
  const boundary = `----relay-speech-${randomBytes(12).toString("hex")}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      )
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`
    ),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  );
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export type SpeechPost = (
  socketPath: string,
  path: string,
  body: Buffer,
  contentType: string,
  timeoutMs: number
) => Promise<{ status: number; body: string }>;

/** POST over the Unix socket (fetch can't use one without undici). */
const postOverSocket: SpeechPost = (socketPath, path, body, contentType, timeoutMs) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: "POST",
        headers: { "content-type": contentType, "content-length": body.length, host: "localhost" }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") })
        );
        res.on("error", reject);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new SpeechError("timeout", "Transcription took too long", 504));
    });
    req.on("error", reject);
    req.end(body);
  });

export interface SpeechService {
  isAvailable(): boolean;
  transcribe(wav: Buffer, language: SpeechLanguage): Promise<TranscribeResponse>;
}

export function createSpeechService(
  config: SpeechConfig | undefined,
  post: SpeechPost = postOverSocket
): SpeechService {
  const isAvailable = (): boolean => {
    if (!config) {
      return false;
    }
    try {
      return fs.statSync(config.socketPath).isSocket();
    } catch {
      return false;
    }
  };

  return {
    isAvailable,
    async transcribe(wav, language) {
      const info = parseSpeechWav(wav);
      if (!config || !isAvailable()) {
        throw new SpeechError("unavailable", "Voice input is not running on the server", 503);
      }
      if (info.durationSec < 0.3) {
        return { text: "", language: language === "auto" ? null : language, durationSec: info.durationSec };
      }
      const { body, contentType } = multipartBody(
        {
          response_format: "verbose_json",
          language,
          audio_ctx: String(audioContextFor(info.durationSec)),
          temperature: "0.0",
          no_timestamps: "true"
        },
        wav
      );
      let reply: { status: number; body: string };
      try {
        reply = await post(config.socketPath, "/inference", body, contentType, config.timeoutMs);
      } catch (err) {
        if (err instanceof SpeechError) {
          throw err;
        }
        throw new SpeechError("unavailable", "Voice input is not running on the server", 503);
      }
      if (reply.status !== 200) {
        throw new SpeechError("failed", `Transcription failed (speech server ${reply.status})`, 502);
      }
      let parsed: { text?: unknown; language?: unknown; error?: unknown };
      try {
        parsed = JSON.parse(reply.body) as typeof parsed;
      } catch {
        throw new SpeechError("failed", "Transcription failed (bad reply)", 502);
      }
      if (typeof parsed.error === "string") {
        throw new SpeechError("failed", `Transcription failed: ${parsed.error}`, 502);
      }
      return {
        text: cleanTranscript(typeof parsed.text === "string" ? parsed.text : ""),
        language: languageCode(parsed.language) ?? (language === "auto" ? null : language),
        durationSec: Math.round(info.durationSec * 10) / 10
      };
    }
  };
}
