import { useCallback, useEffect, useRef, useState } from "react";
import type { SpeechLanguage } from "../shared/speech.js";
import { transcribeSpeech } from "./chatClient.js";
import { MicIcon, PauseIcon, XIcon } from "./icons.js";
import { canSpeak, speakText, toSpeakableText, unlockSpeech, type SpeakHandle } from "./speechOutput.js";
import { UtteranceDetector } from "./utteranceDetector.js";
import { encodeWav16k, MicAccessError, openMicCapture, resampleTo16k, type MicCapture } from "./voiceCapture.js";
import { meterLevel, voiceLanguageName } from "./voiceInput.js";

/**
 * Plan 47: hands-free voice conversation with the session's agent (Antigravity or Claude Code).
 *
 * listen → (pause) → transcribe on the relay → send as a normal prompt → wait for the turn →
 * read the reply aloud → listen again. The chat shows everything as usual; this only adds the
 * voice around it. The agents themselves are text-only (ACP), so this is turn-by-turn, not a
 * full-duplex audio stream.
 */

export type VoicePhase =
  | "off"
  | "starting"
  | "listening"
  | "hearing"
  | "transcribing"
  | "waiting"
  | "speaking"
  | "needs_you"
  | "paused"
  | "error";

export interface VoiceConversationInput {
  language: SpeechLanguage;
  agentName: string;
  /** True while the agent runs a turn in this session. */
  agentBusy: boolean;
  /** The newest assistant reply in this session. */
  latestReply: { id: string; content: string } | null;
  /** An approval or question is waiting for the user. */
  needsAttention: boolean;
  turnError: string | null;
  send: (text: string) => Promise<void> | void;
  cancelTurn: () => void;
}

export interface VoiceConversation {
  phase: VoicePhase;
  active: boolean;
  level: number;
  /** What you said last. */
  heard: string;
  /** The sentence being read aloud. */
  speaking: string;
  message: string | null;
  start: () => void;
  stop: () => void;
  /** Hearing: send now. Speaking: stop reading and listen. */
  next: () => void;
  togglePause: () => void;
  cancelTurn: () => void;
}

/** Quiet this long while listening pauses voice mode (saves battery, frees the mic). */
const IDLE_PAUSE_MS = 3 * 60_000;
/** After sending, a turn that never shows up as running is given up on after this. */
const TURN_START_GRACE_MS = 8_000;

type WakeLockSentinelLike = { release: () => Promise<void> };

/** Reads the live phase (a ref changes across awaits; this keeps TypeScript from narrowing it). */
function readPhase(ref: { current: VoicePhase }): VoicePhase {
  return ref.current;
}

export function useVoiceConversation(input: VoiceConversationInput): VoiceConversation {
  const [phase, setPhaseState] = useState<VoicePhase>("off");
  const [level, setLevel] = useState<number>(0);
  const [heard, setHeard] = useState<string>("");
  const [speaking, setSpeaking] = useState<string>("");
  const [message, setMessage] = useState<string | null>(null);

  const phaseRef = useRef<VoicePhase>("off");
  const inputRef = useRef(input);
  inputRef.current = input;
  const micRef = useRef<MicCapture | null>(null);
  const detectorRef = useRef<UtteranceDetector | null>(null);
  const speechRef = useRef<SpeakHandle | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const replyLanguageRef = useRef<string | null>(null);
  const turnRef = useRef<{ baselineReplyId: string | null; sawBusy: boolean; sentAt: number } | null>(null);
  const idleSinceRef = useRef<number>(0);
  const runRef = useRef<number>(0);

  const setPhase = useCallback((next: VoicePhase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const releaseWakeLock = () => {
    const lock = wakeLockRef.current;
    wakeLockRef.current = null;
    void lock?.release().catch(() => {});
  };

  const requestWakeLock = () => {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock || wakeLockRef.current) return;
    void nav.wakeLock
      .request("screen")
      .then((lock) => {
        if (phaseRef.current === "off") {
          void lock.release().catch(() => {});
        } else {
          wakeLockRef.current = lock;
        }
      })
      .catch(() => {});
  };

  const stopSpeech = () => {
    speechRef.current?.stop();
    speechRef.current = null;
    setSpeaking("");
  };

  const stop = useCallback(() => {
    runRef.current += 1;
    stopSpeech();
    abortRef.current?.abort();
    abortRef.current = null;
    micRef.current?.close();
    micRef.current = null;
    detectorRef.current = null;
    turnRef.current = null;
    releaseWakeLock();
    setLevel(0);
    setPhase("off");
    setMessage(null);
  }, [setPhase]);

  const fail = useCallback(
    (text: string) => {
      stop();
      setPhase("error");
      setMessage(text);
    },
    [stop, setPhase]
  );

  const listen = useCallback(async () => {
    const mic = micRef.current;
    if (!mic || phaseRef.current === "off") return;
    const run = runRef.current;
    try {
      await mic.resumeInput();
    } catch (err) {
      if (runRef.current === run) {
        fail(err instanceof Error ? err.message : "Couldn't use the microphone.");
      }
      return;
    }
    const after = readPhase(phaseRef);
    if (runRef.current !== run || after === "off" || after === "paused") return;
    detectorRef.current?.reset();
    idleSinceRef.current = performance.now();
    setMessage(null);
    setPhase("listening");
  }, [fail, setPhase]);

  const say = useCallback(
    async (text: string, then: "listen" | "stay") => {
      const run = runRef.current;
      micRef.current?.suspendInput();
      setLevel(0);
      setPhase(phaseRef.current === "needs_you" ? "needs_you" : "speaking");
      const handle = speakText(text, {
        language: replyLanguageRef.current ?? inputRef.current.language,
        onChunk: (chunk) => setSpeaking(chunk)
      });
      speechRef.current = handle;
      const result = await handle.done;
      if (runRef.current !== run || speechRef.current !== handle) return;
      speechRef.current = null;
      setSpeaking("");
      if (result === "finished" && then === "listen" && phaseRef.current === "speaking") {
        void listen();
      }
    },
    [listen, setPhase]
  );

  const handleUtterance = useCallback(
    async (samples: Float32Array, sampleRate: number) => {
      const run = runRef.current;
      micRef.current?.suspendInput();
      setLevel(0);
      setPhase("transcribing");
      const controller = new AbortController();
      abortRef.current = controller;
      const requested = inputRef.current.language;
      let text = "";
      try {
        const result = await transcribeSpeech(encodeWav16k(resampleTo16k(samples, sampleRate)), requested, controller.signal);
        text = result.text;
        replyLanguageRef.current = requested === "auto" ? result.language : requested;
      } catch (err) {
        if (runRef.current !== run || controller.signal.aborted) return;
        setMessage(err instanceof Error ? err.message : "Transcription failed");
        void listen();
        return;
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
      if (runRef.current !== run || phaseRef.current !== "transcribing") return;
      if (!text) {
        void listen();
        return;
      }
      setHeard(text);
      const current = inputRef.current;
      if (current.agentBusy) {
        // Can't happen in the normal loop (we don't listen while it works); never drop words.
        setMessage(`${current.agentName} is still working. Say it again when it's done.`);
        void listen();
        return;
      }
      turnRef.current = {
        baselineReplyId: current.latestReply?.id ?? null,
        sawBusy: false,
        sentAt: performance.now()
      };
      setPhase("waiting");
      try {
        await current.send(text);
      } catch {
        // send() reports its own errors through turnError.
      }
    },
    [listen, setPhase]
  );

  const start = useCallback(() => {
    if (phaseRef.current !== "off" && phaseRef.current !== "error") return;
    // Both unlocks must happen inside this tap for iOS.
    unlockSpeech();
    const run = ++runRef.current;
    setMessage(null);
    setHeard("");
    setPhase("starting");
    openMicCapture()
      .then((mic) => {
        if (runRef.current !== run) {
          mic.close();
          return;
        }
        micRef.current = mic;
        const detector = new UtteranceDetector({ sampleRate: mic.sampleRate });
        detectorRef.current = detector;
        mic.onEnded(() => {
          if (runRef.current === run) fail("The microphone was taken by another app.");
        });
        let peak = 0;
        let lastLevelAt = 0;
        mic.onFrame((frame) => {
          const phaseNow = phaseRef.current;
          if (phaseNow !== "listening" && phaseNow !== "hearing") return;
          const event = detector.push(frame.samples, frame.rms);
          peak = Math.max(peak, frame.rms);
          const now = performance.now();
          if (now - lastLevelAt >= 80) {
            lastLevelAt = now;
            setLevel(meterLevel(peak));
            peak = 0;
          }
          if (!event) {
            if (phaseNow === "listening" && now - idleSinceRef.current > IDLE_PAUSE_MS) {
              micRef.current?.suspendInput();
              setLevel(0);
              setPhase("paused");
              setMessage("Paused after a few quiet minutes.");
            }
            return;
          }
          if (event.type === "speech_start") {
            setPhase("hearing");
          } else if (event.type === "discarded") {
            idleSinceRef.current = now;
            setPhase("listening");
          } else {
            void handleUtterance(event.samples, mic.sampleRate);
          }
        });
        requestWakeLock();
        idleSinceRef.current = performance.now();
        setPhase("listening");
      })
      .catch((err: unknown) => {
        if (runRef.current !== run) return;
        setPhase("error");
        setMessage(
          err instanceof MicAccessError || err instanceof Error ? err.message : "Couldn't start the microphone."
        );
      });
  }, [fail, handleUtterance, setPhase]);

  // Follow the agent's turn: approvals and questions, then the reply.
  const { agentBusy, latestReply, needsAttention, turnError, agentName } = input;
  useEffect(() => {
    const turn = turnRef.current;
    const current = phaseRef.current;
    if (!turn || (current !== "waiting" && current !== "needs_you")) return;
    if (agentBusy) turn.sawBusy = true;

    if (needsAttention && current === "waiting") {
      setPhase("needs_you");
      void say(`${agentName} needs you. Check the screen.`, "stay");
      return;
    }
    if (!needsAttention && current === "needs_you") {
      setPhase("waiting");
    }
    if (agentBusy) return;

    const newReply = latestReply && latestReply.id !== turn.baselineReplyId ? latestReply : null;
    if (!turn.sawBusy && !newReply) {
      // The turn hasn't shown up yet; give it a moment (checked again below).
      return;
    }
    turnRef.current = null;
    if (newReply) {
      void say(toSpeakableText(newReply.content) || "Done.", "listen");
    } else if (turnError) {
      void say(`The turn failed. ${turnError}`, "listen");
    } else {
      void listen();
    }
  }, [agentBusy, latestReply, needsAttention, turnError, agentName, say, listen, setPhase]);

  // A send that never started a turn (rejected while busy, network) shouldn't hang voice mode.
  useEffect(() => {
    if (phase !== "waiting") return;
    const timer = window.setInterval(() => {
      const turn = turnRef.current;
      if (turn && !turn.sawBusy && !inputRef.current.agentBusy && performance.now() - turn.sentAt > TURN_START_GRACE_MS) {
        turnRef.current = null;
        const error = inputRef.current.turnError;
        if (error) {
          void say(`The message wasn't sent. ${error}`, "listen");
        } else {
          void listen();
        }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phase, listen, say]);

  const togglePause = useCallback(() => {
    const current = phaseRef.current;
    if (current === "paused") {
      unlockSpeech();
      setMessage(null);
      setPhase("listening");
      void listen();
      return;
    }
    if (current === "listening" || current === "hearing") {
      detectorRef.current?.reset();
      micRef.current?.suspendInput();
      setLevel(0);
      setPhase("paused");
      setMessage(null);
    }
  }, [listen, setPhase]);

  const next = useCallback(() => {
    const current = phaseRef.current;
    if (current === "speaking") {
      stopSpeech();
      void listen();
    } else if (current === "hearing") {
      const event = detectorRef.current?.flush();
      const mic = micRef.current;
      if (event?.type === "utterance" && mic) {
        void handleUtterance(event.samples, mic.sampleRate);
      } else {
        setPhase("listening");
      }
    }
  }, [handleUtterance, listen, setPhase]);

  // iOS mutes the mic in the background: pause instead of listening to silence.
  useEffect(() => {
    const onVisibility = () => {
      const current = phaseRef.current;
      if (document.visibilityState === "hidden" && (current === "listening" || current === "hearing")) {
        detectorRef.current?.reset();
        micRef.current?.suspendInput();
        setLevel(0);
        setPhase("paused");
        setMessage("Paused while the app was in the background.");
      } else if (document.visibilityState === "visible" && phaseRef.current !== "off") {
        requestWakeLock();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [setPhase]);

  useEffect(() => () => stop(), [stop]);

  return {
    phase,
    active: phase !== "off",
    level,
    heard,
    speaking,
    message,
    start,
    stop,
    next,
    togglePause,
    cancelTurn: () => inputRef.current.cancelTurn()
  };
}

/* ------------------------------------------------------------------------------------------------
 * UI
 * --------------------------------------------------------------------------------------------- */

export function VoiceConversationIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
      className="h-4 w-4 shrink-0"
      {...props}
    >
      <path d="M2.5 6.5v3" />
      <path d="M5.25 4v8" />
      <path d="M8 2v12" />
      <path d="M10.75 4.5v7" />
      <path d="M13.5 6.5v3" />
    </svg>
  );
}

/** Starts voice conversation; sits next to the mic in the prompt box. */
export function VoiceConversationButton({ onStart, disabled }: { onStart: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      aria-label="Start voice conversation"
      title={canSpeak() ? "Talk with the agent (replies are read aloud)" : "Talk with the agent"}
      disabled={disabled}
      onClick={onStart}
      className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-default disabled:opacity-50"
    >
      <VoiceConversationIcon />
    </button>
  );
}

function statusFor(convo: VoiceConversation, agentName: string, language: SpeechLanguage): { title: string; detail: string } {
  switch (convo.phase) {
    case "starting":
      return { title: "Starting…", detail: "Allow the microphone if asked" };
    case "listening":
      return { title: "Listening…", detail: `Speak when you're ready · ${voiceLanguageName(language)}` };
    case "hearing":
      return { title: "Hearing you…", detail: "Pause to send it, or tap Send now" };
    case "transcribing":
      return { title: "Transcribing…", detail: "" };
    case "waiting":
      return { title: `${agentName} is working…`, detail: "The reply will be read aloud" };
    case "speaking":
      return { title: `${agentName} is replying`, detail: "" };
    case "needs_you":
      return { title: `${agentName} needs you`, detail: "Answer on screen; voice carries on after" };
    case "paused":
      return { title: "Paused", detail: convo.message ?? "Tap Resume to keep talking" };
    case "error":
      return { title: "Voice mode stopped", detail: convo.message ?? "" };
    default:
      return { title: "", detail: "" };
  }
}

/** The orb: grows with your voice while listening, breathes while the agent speaks. */
function VoiceOrb({ phase, level }: { phase: VoicePhase; level: number }) {
  const listening = phase === "listening" || phase === "hearing";
  const busy = phase === "starting" || phase === "transcribing" || phase === "waiting";
  const tone =
    phase === "hearing"
      ? "bg-rose-400"
      : phase === "listening"
        ? "bg-sky-400"
        : phase === "speaking"
          ? "bg-emerald-400"
          : phase === "needs_you"
            ? "bg-amber-400"
            : "bg-zinc-500";
  // Halo and core stay inside the 48 px box at full volume.
  const scale = listening ? 1 + Math.min(1, level) * 0.3 : 1;
  return (
    <span aria-hidden="true" className="relative flex h-12 w-12 shrink-0 items-center justify-center">
      {busy && (
        <span className="absolute inset-0 animate-spin rounded-full border-2 border-zinc-600 border-t-sky-300" />
      )}
      {phase === "speaking" && (
        <span className="absolute inset-1 animate-ping rounded-full bg-emerald-400/30" />
      )}
      <span
        className={`absolute h-7 w-7 rounded-full opacity-25 transition-transform duration-100 ease-out ${tone}`}
        style={{ transform: `scale(${Math.min(1.7, scale * 1.3)})` }}
      />
      <span
        className={`relative h-7 w-7 rounded-full transition-transform duration-100 ease-out ${tone} ${
          busy ? "scale-50 opacity-70" : ""
        }`}
        style={busy ? undefined : { transform: `scale(${scale})` }}
      />
    </span>
  );
}

/** Takes the composer's place while voice mode is on. */
export function VoiceConversationPanel({
  convo,
  agentName,
  language
}: {
  convo: VoiceConversation;
  agentName: string;
  language: SpeechLanguage;
}) {
  const { title, detail } = statusFor(convo, agentName, language);
  const { phase } = convo;
  const primary =
    phase === "hearing"
      ? { label: "Send now", onClick: convo.next, tone: "rose" as const }
      : phase === "speaking"
        ? { label: "Skip", onClick: convo.next, tone: "emerald" as const }
        : phase === "waiting"
          ? { label: `Stop ${agentName}`, onClick: convo.cancelTurn, tone: "zinc" as const }
          : phase === "error"
            ? { label: "Try again", onClick: convo.start, tone: "sky" as const }
            : null;
  const canPause = phase === "listening" || phase === "hearing" || phase === "paused";
  const toneClass = {
    rose: "bg-rose-500 text-white hover:bg-rose-400",
    emerald: "bg-emerald-500 text-emerald-950 hover:bg-emerald-400",
    zinc: "border border-zinc-700 bg-zinc-800 text-zinc-100 hover:bg-zinc-700",
    sky: "bg-sky-500 text-white hover:bg-sky-400"
  };

  return (
    <section
      aria-label="Voice conversation"
      className="flex flex-col gap-2 rounded-2xl border border-zinc-700/80 bg-zinc-900/90 p-2.5 shadow-lg sm:p-3"
    >
      <div className="flex items-center gap-3">
        <VoiceOrb phase={phase} level={convo.level} />
        <div className="flex min-w-0 flex-1 flex-col" role="status" aria-live="polite">
          <span className="truncate text-sm font-semibold text-zinc-100">{title}</span>
          {detail && <span className="truncate text-xs text-zinc-400">{detail}</span>}
        </div>
        <button
          type="button"
          aria-label="End voice conversation"
          onClick={convo.stop}
          className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-zinc-700 bg-zinc-950/70 text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-200 focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <XIcon className="h-4 w-4" />
        </button>
      </div>

      {(convo.heard || convo.speaking) && (
        <div className="flex flex-col gap-1 rounded-xl bg-zinc-950/60 px-3 py-2 text-[13px] leading-snug">
          {convo.heard && (
            <p className="line-clamp-2 text-zinc-300">
              <span className="mr-1.5 text-[11px] font-semibold uppercase tracking-wide text-sky-300">You</span>
              {convo.heard}
            </p>
          )}
          {convo.speaking && (
            <p className="line-clamp-2 text-zinc-100">
              <span className="mr-1.5 text-[11px] font-semibold uppercase tracking-wide text-emerald-300">{agentName}</span>
              {convo.speaking}
            </p>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          disabled={!canPause}
          aria-label={phase === "paused" ? "Resume listening" : "Pause listening"}
          onClick={convo.togglePause}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-950/70 px-3 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-default disabled:opacity-40"
        >
          {phase === "paused" ? <MicIcon /> : <PauseIcon />}
          {phase === "paused" ? "Resume" : "Pause"}
        </button>
        {primary && (
          <button
            type="button"
            onClick={primary.onClick}
            className={`min-h-11 cursor-pointer rounded-xl px-4 text-xs font-semibold transition focus-visible:ring-2 focus-visible:ring-sky-400 ${toneClass[primary.tone]}`}
          >
            {primary.label}
          </button>
        )}
      </div>
    </section>
  );
}
