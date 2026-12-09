import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  DEFAULT_SPEECH_LANGUAGE,
  isSpeechLanguage,
  SPEECH_LANGUAGES,
  SPEECH_MAX_SECONDS,
  type SpeechLanguage
} from "../shared/speech.js";
import { fetchSpeechStatus, transcribeSpeech } from "./chatClient.js";
import { CheckIcon, MicIcon, XIcon } from "./icons.js";
import { IconButton } from "./IconButton.js";
import {
  canCaptureMic,
  concatFrames,
  encodeWav16k,
  MicAccessError,
  openMicCapture,
  resampleTo16k,
  type MicCapture
} from "./voiceCapture.js";

/* ------------------------------------------------------------------------------------------------
 * Availability: the relay answers once per page load; the mic stays hidden if speech is off.
 * --------------------------------------------------------------------------------------------- */

let availabilityPromise: Promise<boolean> | null = null;

export function resetSpeechAvailabilityForTests(): void {
  availabilityPromise = null;
}

function loadSpeechAvailability(): Promise<boolean> {
  if (!availabilityPromise) {
    availabilityPromise = fetchSpeechStatus()
      .then((status) => status.available)
      .catch(() => {
        // Try again next time something asks (the relay may have been restarting).
        availabilityPromise = null;
        return false;
      });
  }
  return availabilityPromise;
}

/** True once the relay says speech-to-text is up and this browser can record. */
export function useSpeechAvailable(): boolean {
  const [available, setAvailable] = useState<boolean>(false);
  useEffect(() => {
    if (!canCaptureMic()) {
      return;
    }
    let cancelled = false;
    void loadSpeechAvailability().then((value) => {
      if (!cancelled) {
        setAvailable(value);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return available;
}

/* ------------------------------------------------------------------------------------------------
 * Language preference (per device), shared by every voice control on the page.
 * --------------------------------------------------------------------------------------------- */

const LANGUAGE_STORAGE_KEY = "relay.voice.language";
const languageListeners = new Set<() => void>();

function readStoredLanguage(): SpeechLanguage {
  try {
    const stored = window.localStorage?.getItem(LANGUAGE_STORAGE_KEY);
    return isSpeechLanguage(stored) ? stored : DEFAULT_SPEECH_LANGUAGE;
  } catch {
    return DEFAULT_SPEECH_LANGUAGE;
  }
}

export function setVoiceLanguage(next: SpeechLanguage): void {
  try {
    window.localStorage?.setItem(LANGUAGE_STORAGE_KEY, next);
  } catch {
    // Private mode: keep it for this page only.
  }
  for (const listener of languageListeners) {
    listener();
  }
}

export function useVoiceLanguage(): SpeechLanguage {
  return useSyncExternalStore(
    (listener) => {
      languageListeners.add(listener);
      return () => languageListeners.delete(listener);
    },
    readStoredLanguage,
    () => DEFAULT_SPEECH_LANGUAGE
  );
}

export function voiceLanguageName(code: SpeechLanguage): string {
  return SPEECH_LANGUAGES.find((entry) => entry.code === code)?.name ?? code;
}

/* ------------------------------------------------------------------------------------------------
 * Text insertion
 * --------------------------------------------------------------------------------------------- */

/**
 * Puts dictated text at the caret (replacing a selection), with a space on either side when it
 * would otherwise run into a word. Returns the new value and where the caret goes.
 */
export function insertTranscript(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  text: string
): { value: string; caret: number } {
  const start = Math.max(0, Math.min(selectionStart, value.length));
  const end = Math.max(start, Math.min(selectionEnd, value.length));
  const clean = text.trim();
  if (!clean) {
    return { value, caret: end };
  }
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const trail = after.length > 0 && !/^\s/.test(after) ? " " : "";
  const inserted = `${lead}${clean}${trail}`;
  return { value: `${before}${inserted}${after}`, caret: before.length + lead.length + clean.length };
}

/* ------------------------------------------------------------------------------------------------
 * Dictation: tap to record, tap to stop, text goes into the prompt.
 * --------------------------------------------------------------------------------------------- */

export type DictationState = "idle" | "starting" | "recording" | "transcribing";

export interface Dictation {
  state: DictationState;
  /** Seconds recorded so far. */
  elapsedSec: number;
  /** Smoothed input level, 0–1, for the meter. */
  level: number;
  error: string | null;
  start: () => void;
  /** Stops recording and transcribes what was said. */
  finish: () => void;
  /** Throws the recording away. */
  cancel: () => void;
  clearError: () => void;
}

const LEVEL_UPDATE_MS = 80;

/** Maps a speech RMS (quiet ≈ 0.01, loud ≈ 0.3) onto a 0–1 meter. */
export function meterLevel(rms: number): number {
  if (rms <= 0.003) {
    return 0;
  }
  return Math.max(0, Math.min(1, (Math.log10(rms) + 2.5) / 2));
}

export function useDictation({
  language,
  onTranscript
}: {
  language: SpeechLanguage;
  onTranscript: (text: string) => void;
}): Dictation {
  const [state, setState] = useState<DictationState>("idle");
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [level, setLevel] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);

  const micRef = useRef<MicCapture | null>(null);
  const framesRef = useRef<Float32Array[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef<number>(0);
  const runRef = useRef<number>(0);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const languageRef = useRef(language);
  languageRef.current = language;
  const stateRef = useRef<DictationState>("idle");
  stateRef.current = state;

  const releaseMic = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    micRef.current?.close();
    micRef.current = null;
    setLevel(0);
  }, []);

  const cancel = useCallback(() => {
    runRef.current += 1;
    releaseMic();
    abortRef.current?.abort();
    abortRef.current = null;
    framesRef.current = [];
    setState("idle");
    setElapsedSec(0);
  }, [releaseMic]);

  const finish = useCallback(() => {
    const mic = micRef.current;
    if (!mic || stateRef.current !== "recording") {
      return;
    }
    const run = runRef.current;
    const sampleRate = mic.sampleRate;
    releaseMic();
    const frames = framesRef.current;
    framesRef.current = [];
    const samples = resampleTo16k(concatFrames(frames), sampleRate);
    if (samples.length < 16_000 * 0.3) {
      setState("idle");
      setElapsedSec(0);
      setError("That was too short to hear anything. Hold on a moment longer.");
      return;
    }
    setState("transcribing");
    const controller = new AbortController();
    abortRef.current = controller;
    void transcribeSpeech(encodeWav16k(samples), languageRef.current, controller.signal)
      .then((result) => {
        if (runRef.current !== run) {
          return;
        }
        if (result.text) {
          onTranscriptRef.current(result.text);
        } else {
          setError("No speech was recognized. Try again a little closer to the mic.");
        }
      })
      .catch((err: unknown) => {
        if (runRef.current !== run || controller.signal.aborted) {
          return;
        }
        setError(err instanceof Error ? err.message : "Transcription failed");
      })
      .finally(() => {
        if (runRef.current === run) {
          abortRef.current = null;
          setState("idle");
          setElapsedSec(0);
        }
      });
  }, [releaseMic]);

  const start = useCallback(() => {
    if (stateRef.current !== "idle") {
      return;
    }
    const run = ++runRef.current;
    setError(null);
    setState("starting");
    stateRef.current = "starting";
    framesRef.current = [];
    // openMicCapture creates the AudioContext synchronously, inside this tap.
    openMicCapture()
      .then((mic) => {
        if (runRef.current !== run) {
          mic.close();
          return;
        }
        micRef.current = mic;
        startedAtRef.current = performance.now();
        let peak = 0;
        let lastLevelAt = 0;
        mic.onFrame((frame) => {
          framesRef.current.push(frame.samples);
          peak = Math.max(peak, frame.rms);
          const now = performance.now();
          if (now - lastLevelAt >= LEVEL_UPDATE_MS) {
            lastLevelAt = now;
            setLevel(meterLevel(peak));
            peak = 0;
          }
        });
        setState("recording");
        stateRef.current = "recording";
        setElapsedSec(0);
        timerRef.current = window.setInterval(() => {
          const seconds = (performance.now() - startedAtRef.current) / 1000;
          setElapsedSec(Math.floor(seconds));
          if (seconds >= SPEECH_MAX_SECONDS) {
            finish();
          }
        }, 250);
      })
      .catch((err: unknown) => {
        if (runRef.current !== run) {
          return;
        }
        setState("idle");
        setError(
          err instanceof MicAccessError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Couldn't start the microphone."
        );
      });
  }, [finish]);

  // iOS mutes the mic while the app is in the background: keep what was said so far.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden" && stateRef.current === "recording") {
        finish();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [finish]);

  useEffect(() => () => cancel(), [cancel]);

  return {
    state,
    elapsedSec,
    level,
    error,
    start,
    finish,
    cancel,
    clearError: () => setError(null)
  };
}

/* ------------------------------------------------------------------------------------------------
 * UI
 * --------------------------------------------------------------------------------------------- */

export function formatClock(totalSec: number): string {
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

const WAVE_BARS = 32;

/**
 * A scrolling waveform of the last ~2.5 s of input level, so you can see the mic is hearing you.
 * Fixed width: it never changes the layout around it.
 */
export function LevelWave({ level, className = "" }: { level: number; className?: string }) {
  const [history, setHistory] = useState<number[]>(() => new Array<number>(WAVE_BARS).fill(0));
  useEffect(() => {
    setHistory((prev) => [...prev.slice(1), level]);
  }, [level]);
  return (
    <span aria-hidden="true" className={`flex h-6 min-w-0 items-center gap-[2px] overflow-hidden ${className}`}>
      {history.map((value, index) => (
        <span
          key={index}
          className="w-[3px] shrink-0 rounded-full bg-current transition-[height] duration-75 ease-out"
          style={{ height: `${Math.round(3 + Math.min(1, value) * 21)}px`, opacity: 0.35 + (index / WAVE_BARS) * 0.65 }}
        />
      ))}
    </span>
  );
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
    />
  );
}

interface VoiceInputButtonProps {
  dictation: Dictation;
  language: SpeechLanguage;
  disabled?: boolean;
  /** "inline" = quiet icon inside the prompt box (like the full-screen button); "toolbar" = bordered. */
  variant?: "inline" | "toolbar";
  onStart?: () => void;
}

/** The mic button. Recording itself is shown by `VoiceRecordingBar`, over the text. */
export function VoiceInputButton({
  dictation,
  language,
  disabled,
  variant = "inline",
  onStart
}: VoiceInputButtonProps) {
  const busy = dictation.state !== "idle";
  const start = () => {
    onStart?.();
    dictation.start();
  };
  if (variant === "toolbar") {
    return (
      <IconButton
        label="Voice input"
        tooltip={`Dictate (${voiceLanguageName(language)})`}
        disabled={disabled || busy}
        onClick={start}
        className="min-h-11 min-w-11"
      >
        <MicIcon className={dictation.state === "starting" ? "h-4 w-4 shrink-0 animate-pulse" : undefined} />
      </IconButton>
    );
  }
  return (
    <button
      type="button"
      aria-label="Voice input"
      title={`Dictate (${voiceLanguageName(language)})`}
      disabled={disabled || busy}
      onClick={start}
      className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-default disabled:opacity-60"
    >
      <MicIcon className={dictation.state === "starting" ? "h-4 w-4 shrink-0 animate-pulse text-rose-300" : "h-4 w-4 shrink-0"} />
    </button>
  );
}

/**
 * Shown over the prompt text while recording or transcribing: pulsing dot, waveform, time,
 * Cancel and Done. It covers the text box instead of taking space, so nothing around it moves.
 */
export function VoiceRecordingBar({
  dictation,
  className = ""
}: {
  dictation: Dictation;
  className?: string;
}) {
  const { state } = dictation;
  if (state !== "recording" && state !== "transcribing") {
    return null;
  }
  const recording = state === "recording";
  return (
    <div
      className={`flex items-center gap-2 rounded-xl border px-2.5 ${
        recording ? "border-rose-500/40 bg-zinc-900 text-rose-200" : "border-sky-500/40 bg-zinc-900 text-sky-200"
      } ${className}`}
    >
      {recording ? (
        <>
          <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-400" />
          </span>
          <span
            role="status"
            aria-label={`Recording ${formatClock(dictation.elapsedSec)}`}
            className="w-9 shrink-0 font-mono text-xs tabular-nums text-rose-100"
          >
            {formatClock(dictation.elapsedSec)}
          </span>
          <LevelWave level={dictation.level} className="flex-1 justify-end text-rose-300" />
        </>
      ) : (
        <span role="status" className="flex flex-1 items-center gap-2 text-xs font-medium">
          <Spinner />
          Transcribing…
        </span>
      )}
      <button
        type="button"
        aria-label={recording ? "Cancel recording" : "Cancel transcription"}
        onClick={() => dictation.cancel()}
        className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-300 transition hover:bg-zinc-800 hover:text-white focus-visible:ring-2 focus-visible:ring-sky-400"
      >
        <XIcon className="h-4 w-4" />
      </button>
      {recording && (
        <button
          type="button"
          aria-label="Stop and transcribe"
          onClick={() => dictation.finish()}
          className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-rose-500 text-white transition hover:bg-rose-400 focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <CheckIcon className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

/** Dictation language picker, styled like the composer's other selects. */
export function VoiceLanguageSelect({ className = "" }: { className?: string }) {
  const language = useVoiceLanguage();
  return (
    <select
      aria-label="Voice language"
      title="Language you speak in"
      value={language}
      onChange={(e) => {
        if (isSpeechLanguage(e.target.value)) {
          setVoiceLanguage(e.target.value);
        }
      }}
      className={`min-h-11 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-base text-zinc-200 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 sm:text-xs ${className}`}
    >
      {SPEECH_LANGUAGES.map((entry) => (
        <option key={entry.code} value={entry.code}>
          {`Voice: ${entry.name}`}
        </option>
      ))}
    </select>
  );
}

/** One-line error under the prompt (mic blocked, nothing recognized…). */
export function VoiceErrorNotice({ dictation }: { dictation: Dictation }) {
  if (!dictation.error) {
    return null;
  }
  return (
    <div
      role="status"
      className="flex items-start justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-950/20 px-2.5 py-1.5 text-[11px] text-amber-100"
    >
      <span>{dictation.error}</span>
      <button
        type="button"
        aria-label="Dismiss voice error"
        onClick={() => dictation.clearError()}
        className="shrink-0 cursor-pointer text-amber-200/80 hover:text-white"
      >
        <XIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
