import { SPEECH_SAMPLE_RATE } from "../shared/speech.js";

/**
 * Plan 46: microphone capture for voice input.
 *
 * Records raw PCM with an AudioWorklet (not MediaRecorder): every browser gives the same samples,
 * the level meter and silence detection read them live, and the relay gets the 16 kHz mono WAV
 * whisper.cpp wants without ffmpeg. iOS home-screen apps can't use the Web Speech API (WebKit bug
 * 225298), so transcription always runs on the relay.
 */

const WORKLET_SOURCE = `
class RelayMicTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length > 0) {
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor("relay-mic-tap", RelayMicTap);
`;

export interface MicFrame {
  samples: Float32Array;
  /** Root-mean-square level of this frame, 0–1. */
  rms: number;
}

export interface MicCapture {
  readonly sampleRate: number;
  /** Called for every audio block (~3 ms) until close(). */
  onFrame(listener: (frame: MicFrame) => void): () => void;
  /**
   * Plan 47: lets go of the microphone but keeps the (already unlocked) AudioContext, so iOS
   * switches back to normal playback (speaker, full volume) while a reply is read aloud.
   */
  suspendInput(): void;
  /** Takes the microphone again. No tap needed: the context stays unlocked. */
  resumeInput(): Promise<void>;
  /** Called once if the OS takes the microphone away (a call, another app). */
  onEnded(listener: () => void): void;
  close(): void;
}

export class MicAccessError extends Error {
  constructor(
    readonly reason: "denied" | "unsupported" | "no_device" | "failed",
    message: string
  ) {
    super(message);
    this.name = "MicAccessError";
  }
}

type AudioContextCtor = typeof AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") {
    return null;
  }
  const w = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/** True when this browser can record for voice input at all. */
export function canCaptureMic(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    audioContextCtor() !== null &&
    typeof AudioWorkletNode !== "undefined"
  );
}

function micErrorFrom(err: unknown): MicAccessError {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new MicAccessError(
      "denied",
      "Microphone access is blocked. Allow it for this site in your browser settings, then try again."
    );
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return new MicAccessError("no_device", "No microphone was found.");
  }
  return new MicAccessError(
    "failed",
    err instanceof Error && err.message ? `Couldn't start the microphone: ${err.message}` : "Couldn't start the microphone."
  );
}

/**
 * Opens the microphone. Call it straight from a tap: the AudioContext is created before the
 * first await, which is what lets iOS start audio.
 */
export async function openMicCapture(): Promise<MicCapture> {
  const Ctor = audioContextCtor();
  if (!Ctor || !canCaptureMic()) {
    throw new MicAccessError("unsupported", "This browser can't record audio.");
  }
  const context = new Ctor();
  void context.resume().catch(() => {});

  const requestStream = () =>
    navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });

  let stream: MediaStream | null;
  try {
    stream = await requestStream();
  } catch (err) {
    void context.close().catch(() => {});
    throw micErrorFrom(err);
  }

  const listeners = new Set<(frame: MicFrame) => void>();
  let closed = false;
  let moduleUrl: string | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let tap: AudioWorkletNode | null = null;
  let sink: GainNode | null = null;
  const endedListeners = new Set<() => void>();

  const stopStream = () => {
    for (const track of stream?.getTracks() ?? []) {
      track.stop();
    }
    stream = null;
    try {
      source?.disconnect();
    } catch {
      // Already disconnected.
    }
    source = null;
  };

  // The OS can take the mic away (a call, another app). track.stop() doesn't fire "ended".
  const watchStream = (watched: MediaStream) => {
    for (const track of watched.getAudioTracks()) {
      track.addEventListener("ended", () => {
        if (stream === watched && !closed) {
          for (const listener of endedListeners) {
            listener();
          }
          close();
        }
      });
    }
  };

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    listeners.clear();
    stopStream();
    try {
      tap?.disconnect();
      sink?.disconnect();
    } catch {
      // Already disconnected.
    }
    if (tap) {
      tap.port.onmessage = null;
    }
    void context.close().catch(() => {});
    if (moduleUrl) {
      URL.revokeObjectURL(moduleUrl);
    }
  };

  try {
    moduleUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "text/javascript" }));
    await context.audioWorklet.addModule(moduleUrl);
    if (context.state === "suspended") {
      await context.resume().catch(() => {});
    }
    source = context.createMediaStreamSource(stream!);
    tap = new AudioWorkletNode(context, "relay-mic-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit"
    });
    // A silent sink keeps the graph pulling audio on every browser without playing it back.
    sink = context.createGain();
    sink.gain.value = 0;
    source.connect(tap);
    tap.connect(sink);
    sink.connect(context.destination);
    tap.port.onmessage = (event: MessageEvent<Float32Array>) => {
      if (closed) {
        return;
      }
      const samples = event.data;
      const frame: MicFrame = { samples, rms: rmsOf(samples) };
      for (const listener of listeners) {
        listener(frame);
      }
    };
  } catch (err) {
    close();
    throw micErrorFrom(err);
  }

  watchStream(stream);

  return {
    sampleRate: context.sampleRate,
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    suspendInput() {
      if (!closed) {
        stopStream();
      }
    },
    async resumeInput() {
      if (closed || stream) {
        return;
      }
      let next: MediaStream;
      try {
        next = await requestStream();
      } catch (err) {
        throw micErrorFrom(err);
      }
      if (closed || stream) {
        for (const track of next.getTracks()) {
          track.stop();
        }
        return;
      }
      if (context.state === "suspended") {
        await context.resume().catch(() => {});
      }
      stream = next;
      source = context.createMediaStreamSource(next);
      if (tap) {
        source.connect(tap);
      }
      watchStream(next);
    },
    onEnded(listener) {
      endedListeners.add(listener);
    },
    close
  };
}

export function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i]!;
    sum += value * value;
  }
  return Math.sqrt(sum / samples.length);
}

/** Joins recorded blocks into one buffer. */
export function concatFrames(frames: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const frame of frames) {
    total += frame.length;
  }
  const out = new Float32Array(total);
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.length;
  }
  return out;
}

/**
 * Resamples to 16 kHz. Each output sample averages the input samples it covers, which also
 * filters out the high frequencies that would alias when going down from 44.1/48 kHz.
 */
export function resampleTo16k(input: Float32Array, inputRate: number): Float32Array {
  if (inputRate === SPEECH_SAMPLE_RATE) {
    return input.slice(0);
  }
  const ratio = inputRate / SPEECH_SAMPLE_RATE;
  const outLength = Math.floor(input.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const start = i * ratio;
    const end = Math.min(input.length, start + ratio);
    if (ratio <= 1) {
      // Upsampling: linear interpolation.
      const base = Math.floor(start);
      const next = Math.min(input.length - 1, base + 1);
      const t = start - base;
      out[i] = input[base]! * (1 - t) + input[next]! * t;
      continue;
    }
    let sum = 0;
    let count = 0;
    for (let j = Math.floor(start); j < end; j += 1) {
      sum += input[j]!;
      count += 1;
    }
    out[i] = count > 0 ? sum / count : 0;
  }
  return out;
}

/** 16-bit PCM mono WAV at 16 kHz. */
export function encodeWav16k(samples: Float32Array): Blob {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SPEECH_SAMPLE_RATE, true);
  view.setUint32(28, SPEECH_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}
