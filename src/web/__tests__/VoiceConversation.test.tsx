// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MicCapture, MicFrame } from "../voiceCapture.js";

const transcribeSpeech = vi.fn();
vi.mock("../chatClient.js", () => ({
  transcribeSpeech: (...args: unknown[]) => transcribeSpeech(...args),
  fetchSpeechStatus: async () => ({ available: true })
}));

let frameListener: ((frame: MicFrame) => void) | null = null;
const mic = {
  suspendInput: vi.fn(),
  resumeInput: vi.fn(async () => {}),
  close: vi.fn()
};
vi.mock("../voiceCapture.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../voiceCapture.js")>();
  return {
    ...actual,
    canCaptureMic: () => true,
    openMicCapture: async (): Promise<MicCapture> => ({
      sampleRate: 16000,
      onFrame(listener) {
        frameListener = listener;
        return () => {
          frameListener = null;
        };
      },
      suspendInput: mic.suspendInput,
      resumeInput: mic.resumeInput,
      onEnded: () => {},
      close: mic.close
    })
  };
});

const { UtteranceDetector } = await import("../utteranceDetector.js");
const { pickVoice, speakText, splitForSpeech, toSpeakableText } = await import("../speechOutput.js");
const { useVoiceConversation, VoiceConversationButton, VoiceConversationPanel } = await import(
  "../voiceConversation.js"
);

const BLOCK = 128; // samples per AudioWorklet block
function block(rms: number): Float32Array {
  return new Float32Array(BLOCK).fill(rms);
}
/** Feeds `ms` of audio at level `rms` into a detector, returning the events. */
function feed(detector: InstanceType<typeof UtteranceDetector>, rms: number, ms: number, rate = 16000) {
  const events = [];
  const blocks = Math.round(((ms / 1000) * rate) / BLOCK);
  for (let i = 0; i < blocks; i += 1) {
    const event = detector.push(block(rms), rms);
    if (event) events.push(event);
  }
  return events;
}

describe("UtteranceDetector", () => {
  it("finds a spoken turn after a pause, with a little audio from before it", () => {
    const detector = new UtteranceDetector({ sampleRate: 16000 });
    expect(feed(detector, 0.003, 1000)).toEqual([]);
    const during = feed(detector, 0.1, 1500);
    expect(during).toEqual([{ type: "speech_start" }]);
    const after = feed(detector, 0.003, 1300);
    expect(after).toHaveLength(1);
    const utterance = after[0]!;
    expect(utterance.type).toBe("utterance");
    if (utterance.type === "utterance") {
      // pre-roll (~350 ms) + speech (1.5 s) + the pause that ended it (~1.1 s)
      expect(utterance.durationMs).toBeGreaterThan(2700);
      expect(utterance.durationMs).toBeLessThan(3200);
    }
  });

  it("ignores a click or cough and adapts to a noisy room", () => {
    const detector = new UtteranceDetector({ sampleRate: 16000 });
    expect(feed(detector, 0.2, 50)).toEqual([]); // too short to start
    // A noisy room raises the start threshold above its own level.
    feed(detector, 0.008, 3000);
    expect(detector.startThreshold).toBeGreaterThan(0.012);
    expect(feed(detector, 0.008, 1000)).toEqual([]);
    const blip = new UtteranceDetector({ sampleRate: 16000, minSpeechMs: 400 });
    feed(blip, 0.1, 150);
    expect(feed(blip, 0.002, 1200)).toEqual([{ type: "discarded" }]);
  });

  it("cuts very long speech and can be ended early", () => {
    const detector = new UtteranceDetector({ sampleRate: 16000, maxMs: 2000 });
    const events = feed(detector, 0.1, 2600);
    // Cut at the limit; speech that carries on starts the next utterance.
    expect(events.map((e) => e.type)).toEqual(["speech_start", "utterance", "speech_start"]);
    const early = new UtteranceDetector({ sampleRate: 16000 });
    feed(early, 0.1, 600);
    expect(early.flush()?.type).toBe("utterance");
    expect(early.flush()).toBeNull();
  });
});

describe("speech output", () => {
  it("turns a Markdown reply into something to listen to", () => {
    const reply = [
      "## Done",
      "I added **dark mode** to [the settings page](src/settings.tsx).",
      "",
      "```ts",
      "const dark = true;",
      "```",
      "- Toggle in `Settings`",
      "- Test in `src/web/__tests__/settings/DarkModeToggle.test.tsx`",
      "See https://example.com/docs for more"
    ].join("\n");
    expect(toSpeakableText(reply)).toBe(
      "Done. I added dark mode to the settings page. (There's a code block on screen.) Toggle in Settings. Test in a file path. See a link for more."
    );
    expect(toSpeakableText("Pick one:\n```relay-question\n{}\n```")).toBe(
      "Pick one: (There are choices on screen.)"
    );
    expect(toSpeakableText("| a | b |\n| - | - |\n| 1 | 2 |")).toBe("(There's a table on screen.)");
  });

  it("keeps long replies short and says the rest is on screen", () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
    const spoken = toSpeakableText(long, 200);
    expect(spoken.length).toBeLessThan(240);
    expect(spoken.endsWith("The rest is on screen.")).toBe(true);
  });

  it("splits into whole sentences", () => {
    expect(splitForSpeech("One. Two? Three!", 8)).toEqual(["One.", "Two?", "Three!"]);
    expect(splitForSpeech("One. Two.", 50)).toEqual(["One. Two."]);
    const chunks = splitForSpeech(`${"word ".repeat(80)}end.`, 100);
    expect(chunks.every((chunk) => chunk.length <= 100)).toBe(true);
  });

  it("picks the best voice for the language", () => {
    const voices = [
      { name: "Fred", lang: "en-US", localService: true, default: false },
      { name: "Samantha (Enhanced)", lang: "en-US", localService: true, default: false },
      { name: "Linh", lang: "vi-VN", localService: true, default: false }
    ] as SpeechSynthesisVoice[];
    expect(pickVoice(voices, "en")?.name).toBe("Samantha (Enhanced)");
    expect(pickVoice(voices, "vi")?.name).toBe("Linh");
    expect(pickVoice(voices, "ja")).toBeNull();
  });
});

/* ---------------------------------------------------------------------------------------------- */

class FakeUtterance {
  text: string;
  lang = "";
  rate = 1;
  volume = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}
const spoken: FakeUtterance[] = [];
const synth = {
  speak: vi.fn((u: FakeUtterance) => spoken.push(u)),
  cancel: vi.fn(),
  getVoices: () => []
};

function finishSpeaking() {
  act(() => {
    for (const u of spoken.splice(0)) u.onend?.();
  });
}

function speech(ms: number, rms: number) {
  act(() => {
    const blocks = Math.round(((ms / 1000) * 16000) / BLOCK);
    for (let i = 0; i < blocks; i += 1) frameListener?.({ samples: block(rms), rms });
  });
}

function Harness({ send }: { send: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ id: string; content: string } | null>({ id: "old", content: "Earlier." });
  const [attention, setAttention] = useState(false);
  const convo = useVoiceConversation({
    language: "en",
    agentName: "Claude",
    agentBusy: busy,
    latestReply: reply,
    needsAttention: attention,
    turnError: null,
    send: (text) => {
      send(text);
      setBusy(true);
    },
    cancelTurn: () => setBusy(false)
  });
  return (
    <div>
      {convo.active ? (
        <VoiceConversationPanel convo={convo} agentName="Claude" language="en" />
      ) : (
        <VoiceConversationButton onStart={convo.start} />
      )}
      <button type="button" onClick={() => setAttention(true)}>ask approval</button>
      <button type="button" onClick={() => setAttention(false)}>approve</button>
      <button
        type="button"
        onClick={() => {
          setReply({ id: "new", content: "**Done.** I added the toggle." });
          setBusy(false);
        }}
      >
        finish turn
      </button>
    </div>
  );
}

describe("voice conversation", () => {
  beforeEach(() => {
    spoken.length = 0;
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
    transcribeSpeech.mockResolvedValue({ text: "Add a dark mode toggle", language: "en", durationSec: 2 });
    mic.suspendInput.mockClear();
    mic.resumeInput.mockClear();
    mic.close.mockClear();
    synth.speak.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    frameListener = null;
  });

  it("listens, sends what you said, reads the reply, then listens again", async () => {
    const send = vi.fn();
    render(<Harness send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice conversation" }));
    // The tap unlocks speech for iOS.
    expect(synth.speak).toHaveBeenCalledTimes(1);
    spoken.length = 0;
    expect(await screen.findByText("Listening…")).toBeTruthy();

    speech(500, 0.003);
    speech(1200, 0.1);
    expect(screen.getByText("Hearing you…")).toBeTruthy();
    speech(1300, 0.002);

    await waitFor(() => expect(send).toHaveBeenCalledWith("Add a dark mode toggle"));
    expect(mic.suspendInput).toHaveBeenCalled();
    expect(transcribeSpeech.mock.calls[0]![1]).toBe("en");
    expect(screen.getByText("Claude is working…")).toBeTruthy();
    expect(screen.getByText("Add a dark mode toggle")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "finish turn" }));
    await waitFor(() => expect(spoken.map((u) => u.text)).toEqual(["Done. I added the toggle."]));
    expect(screen.getByText("Claude is replying")).toBeTruthy();

    finishSpeaking();
    await waitFor(() => expect(screen.getByText("Listening…")).toBeTruthy());
    expect(mic.resumeInput).toHaveBeenCalled();
  });

  it("speaks up when the agent needs an approval and carries on after", async () => {
    render(<Harness send={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice conversation" }));
    await screen.findByText("Listening…");
    spoken.length = 0;
    speech(1200, 0.1);
    speech(1300, 0.002);
    await screen.findByText("Claude is working…");

    fireEvent.click(screen.getByRole("button", { name: "ask approval" }));
    expect(await screen.findByText("Claude needs you")).toBeTruthy();
    expect(spoken.map((u) => u.text)).toEqual(["Claude needs you. Check the screen."]);
    finishSpeaking();
    // Still waiting for the answer, not listening.
    expect(screen.getByText("Claude needs you")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "approve" }));
    expect(await screen.findByText("Claude is working…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "finish turn" }));
    await waitFor(() => expect(spoken.length).toBe(1));
  });

  it("Skip stops reading; Send now sends before the pause; Pause and End let go of the mic", async () => {
    const send = vi.fn();
    render(<Harness send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice conversation" }));
    await screen.findByText("Listening…");

    speech(800, 0.1);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(send).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "finish turn" }));
    await screen.findByText("Claude is replying");
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(synth.cancel).toHaveBeenCalled();
    await screen.findByText("Listening…");

    fireEvent.click(screen.getByRole("button", { name: "Pause listening" }));
    expect(screen.getByText("Paused")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume listening" }));
    await screen.findByText("Listening…");

    fireEvent.click(screen.getByRole("button", { name: "End voice conversation" }));
    expect(mic.close).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Start voice conversation" })).toBeTruthy();
  });

  it("goes back to listening when nothing was recognized", async () => {
    transcribeSpeech.mockResolvedValue({ text: "", language: "en", durationSec: 1 });
    const send = vi.fn();
    render(<Harness send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Start voice conversation" }));
    await screen.findByText("Listening…");
    speech(1000, 0.1);
    speech(1300, 0.002);
    await waitFor(() => expect(transcribeSpeech).toHaveBeenCalled());
    await screen.findByText("Listening…");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("speakText watchdog", () => {
  it("moves on when the browser never reports the end of a chunk", async () => {
    vi.useFakeTimers();
    spoken.length = 0;
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);
    Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
    const handle = speakText("First sentence. Second sentence.", { language: "en" });
    expect(spoken).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(handle.done).resolves.toBe("finished");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});
