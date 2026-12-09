import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import { loadServerConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  audioContextFor,
  cleanTranscript,
  createSpeechService,
  parseSpeechWav
} from "../speech.js";

function wav(seconds: number, { sampleRate = 16000, channels = 1, bits = 16 } = {}): Buffer {
  const dataBytes = Math.round(seconds * sampleRate) * channels * (bits / 8);
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * (bits / 8), 28);
  buffer.writeUInt16LE(channels * (bits / 8), 32);
  buffer.writeUInt16LE(bits, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  return buffer;
}

function testConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot: "./workspace/repos",
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp",
    ...overrides
  };
}

const AUTH = { "Tailscale-User-Login": "owner@example.com" };

describe("speech helpers", () => {
  it("accepts 16 kHz mono 16-bit WAV and reports its length", () => {
    expect(parseSpeechWav(wav(2.5)).durationSec).toBeCloseTo(2.5, 3);
  });

  it("refuses other formats, non-WAV data and clips over 2 minutes", () => {
    expect(() => parseSpeechWav(Buffer.from("not audio at all, not even close....................")))
      .toThrow(/WAV/);
    expect(() => parseSpeechWav(wav(1, { sampleRate: 48000 }))).toThrow(/16 kHz mono/);
    expect(() => parseSpeechWav(wav(1, { channels: 2 }))).toThrow(/16 kHz mono/);
    expect(() => parseSpeechWav(wav(125))).toThrow(/longer than 2 minutes/);
  });

  it("sizes Whisper's audio context to the clip, full window near 30 s", () => {
    expect(audioContextFor(1)).toBe(256);
    expect(audioContextFor(11)).toBe(Math.ceil(11 * 55) + 64);
    // Always covers the clip (50 frames per second).
    for (const seconds of [3, 8, 15, 22]) {
      expect(audioContextFor(seconds)).toBeGreaterThan(seconds * 50);
    }
    expect(audioContextFor(26)).toBe(0);
    expect(audioContextFor(90)).toBe(0);
  });

  it("drops Whisper's non-speech markers", () => {
    expect(cleanTranscript(" [BLANK_AUDIO]")).toBe("");
    expect(cleanTranscript(" Hello there. [Music]\n How are you?")).toBe("Hello there. How are you?");
    expect(cleanTranscript("(music playing) Fix the bug")).toBe("Fix the bug");
  });
});

describe("speech service over a Unix socket", () => {
  let dir: string;
  let socketPath: string;
  let server: http.Server;
  let lastRequest: { path: string; fields: Record<string, string>; fileBytes: number } | null;
  let reply: { status: number; body: unknown };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "speech-"));
    socketPath = path.join(dir, "whisper.sock");
    lastRequest = null;
    reply = { status: 200, body: { language: "english", text: " Run the tests. [BLANK_AUDIO]\n" } };
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        void (async () => {
          const form = await new Response(Buffer.concat(chunks), {
            headers: { "content-type": req.headers["content-type"] ?? "" }
          }).formData();
          const fields: Record<string, string> = {};
          let fileBytes = 0;
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") {
              fields[name] = value;
            } else {
              fileBytes = value.size;
            }
          }
          lastRequest = { path: req.url ?? "", fields, fileBytes };
          res.writeHead(reply.status, { "content-type": "application/json" });
          res.end(JSON.stringify(reply.body));
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sends the clip with language and audio context, and cleans the reply", async () => {
    const service = createSpeechService({ socketPath, timeoutMs: 5000 });
    expect(service.isAvailable()).toBe(true);
    const clip = wav(4);
    const result = await service.transcribe(clip, "en");
    expect(result).toEqual({ text: "Run the tests.", language: "en", durationSec: 4 });
    expect(lastRequest).toMatchObject({
      path: "/inference",
      fields: { language: "en", response_format: "verbose_json", audio_ctx: String(audioContextFor(4)) },
      fileBytes: clip.length
    });
  });

  it("reports the detected language for auto", async () => {
    reply = { status: 200, body: { language: "vietnamese", text: " Xin chào" } };
    const service = createSpeechService({ socketPath, timeoutMs: 5000 });
    await expect(service.transcribe(wav(2), "auto")).resolves.toMatchObject({
      text: "Xin chào",
      language: "vi"
    });
  });

  it("skips the server for a clip too short to hold a word", async () => {
    const service = createSpeechService({ socketPath, timeoutMs: 5000 });
    await expect(service.transcribe(wav(0.1), "en")).resolves.toMatchObject({ text: "" });
    expect(lastRequest).toBeNull();
  });

  it("turns a whisper error into a 502", async () => {
    reply = { status: 500, body: { error: "failed to process audio" } };
    const service = createSpeechService({ socketPath, timeoutMs: 5000 });
    await expect(service.transcribe(wav(2), "en")).rejects.toMatchObject({ status: 502 });
  });

  it("serves the routes: status, transcribe, bad language, bad audio", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: testConfig({ speech: { socketPath, timeoutMs: 5000 } }),
        db
      });
      const status = await app.request("/api/speech", { headers: AUTH });
      await expect(status.json()).resolves.toEqual({ available: true });

      const ok = await app.request("/api/speech/transcribe?language=en", {
        method: "POST",
        headers: { ...AUTH, "content-type": "audio/wav" },
        body: new Uint8Array(wav(3))
      });
      expect(ok.status).toBe(200);
      await expect(ok.json()).resolves.toMatchObject({ text: "Run the tests.", language: "en" });

      const badLanguage = await app.request("/api/speech/transcribe?language=klingon", {
        method: "POST",
        headers: { ...AUTH, "content-type": "audio/wav" },
        body: new Uint8Array(wav(1))
      });
      expect(badLanguage.status).toBe(400);

      const badAudio = await app.request("/api/speech/transcribe", {
        method: "POST",
        headers: { ...AUTH, "content-type": "audio/wav" },
        body: new Uint8Array(wav(1, { sampleRate: 44100 }))
      });
      expect(badAudio.status).toBe(400);
    } finally {
      db.close();
    }
  });
});

describe("speech off", () => {
  it("reports unavailable without SPEECH_SOCKET and answers 503 to a clip", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: testConfig(), db });
      const status = await app.request("/api/speech", { headers: AUTH });
      await expect(status.json()).resolves.toEqual({ available: false });
      const res = await app.request("/api/speech/transcribe", {
        method: "POST",
        headers: { ...AUTH, "content-type": "audio/wav" },
        body: new Uint8Array(wav(2))
      });
      expect(res.status).toBe(503);
    } finally {
      db.close();
    }
  });

  it("reads SPEECH_SOCKET and SPEECH_TIMEOUT_MS", () => {
    const config = loadServerConfig({
      SPEECH_SOCKET: "/run/relay-speech/whisper.sock",
      SPEECH_TIMEOUT_MS: "30000"
    });
    expect(config.speech).toEqual({ socketPath: "/run/relay-speech/whisper.sock", timeoutMs: 30000 });
    expect(loadServerConfig({}).speech).toBeUndefined();
  });
});
