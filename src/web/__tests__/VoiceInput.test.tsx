// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MicCapture, MicFrame } from "../voiceCapture.js";

const transcribeSpeech = vi.fn();
const fetchSpeechStatus = vi.fn();
vi.mock("../chatClient.js", () => ({
  transcribeSpeech: (...args: unknown[]) => transcribeSpeech(...args),
  fetchSpeechStatus: (...args: unknown[]) => fetchSpeechStatus(...args)
}));

let frameListener: ((frame: MicFrame) => void) | null = null;
const closeMic = vi.fn();
const openMicCapture = vi.fn();
vi.mock("../voiceCapture.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../voiceCapture.js")>();
  return {
    ...actual,
    canCaptureMic: () => true,
    openMicCapture: () => openMicCapture()
  };
});

const { concatFrames, encodeWav16k, MicAccessError, resampleTo16k, rmsOf } = await import(
  "../voiceCapture.js"
);
const {
  formatClock,
  insertTranscript,
  meterLevel,
  resetSpeechAvailabilityForTests,
  setVoiceLanguage,
  useDictation,
  useSpeechAvailable,
  useVoiceLanguage,
  VoiceErrorNotice,
  VoiceInputButton,
  VoiceLanguageSelect,
  VoiceRecordingBar
} = await import("../voiceInput.js");

function fakeMic(sampleRate = 48000): MicCapture {
  return {
    sampleRate,
    onFrame(listener) {
      frameListener = listener;
      return () => {
        frameListener = null;
      };
    },
    suspendInput: () => {},
    resumeInput: async () => {},
    onEnded: () => {},
    close: closeMic
  };
}

function speak(seconds: number, sampleRate = 48000) {
  const samples = new Float32Array(Math.round(seconds * sampleRate)).fill(0.2);
  act(() => {
    frameListener?.({ samples, rms: 0.2 });
  });
}

function Harness() {
  const language = useVoiceLanguage();
  const available = useSpeechAvailable();
  const [text, setText] = useState("Fix the");
  const dictation = useDictation({
    language,
    onTranscript: (spoken) => setText((prev) => insertTranscript(prev, prev.length, prev.length, spoken).value)
  });
  return (
    <div>
      <output aria-label="prompt">{text}</output>
      {available && <VoiceInputButton dictation={dictation} language={language} />}
      <VoiceRecordingBar dictation={dictation} />
      <VoiceLanguageSelect />
      <VoiceErrorNotice dictation={dictation} />
    </div>
  );
}

describe("audio helpers", () => {
  it("resamples 48 kHz to 16 kHz by averaging, and keeps 16 kHz as is", () => {
    const input = new Float32Array([0, 0.3, 0.6, 0.3, 0.3, 0.3]);
    expect(Array.from(resampleTo16k(input, 48000))).toEqual([
      expect.closeTo(0.3, 5),
      expect.closeTo(0.3, 5)
    ]);
    expect(resampleTo16k(new Float32Array(16000), 16000)).toHaveLength(16000);
    expect(resampleTo16k(new Float32Array(44100), 44100)).toHaveLength(16000);
  });

  it("encodes a 16 kHz mono 16-bit WAV with a correct header", async () => {
    const blob = encodeWav16k(new Float32Array([0, 1, -1, 2]));
    const bytes = await new Promise<ArrayBuffer>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.readAsArrayBuffer(blob);
    });
    const view = new DataView(bytes);
    expect(blob.type).toBe("audio/wav");
    expect(blob.size).toBe(44 + 8);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getInt16(46, true)).toBe(32767);
    expect(view.getInt16(48, true)).toBe(-32768);
    expect(view.getInt16(50, true)).toBe(32767); // clipped
  });

  it("measures level and joins frames", () => {
    expect(rmsOf(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5);
    expect(concatFrames([new Float32Array([1]), new Float32Array([2, 3])])).toEqual(
      new Float32Array([1, 2, 3])
    );
    expect(meterLevel(0)).toBe(0);
    expect(meterLevel(0.3)).toBeGreaterThan(meterLevel(0.02));
    expect(meterLevel(5)).toBe(1);
    expect(formatClock(75)).toBe("1:15");
  });
});

describe("insertTranscript", () => {
  it("adds spaces only where words would touch", () => {
    expect(insertTranscript("", 0, 0, " hello ")).toEqual({ value: "hello", caret: 5 });
    expect(insertTranscript("Fix the", 7, 7, "bug")).toEqual({ value: "Fix the bug", caret: 11 });
    expect(insertTranscript("Fix bug", 3, 3, "the")).toEqual({ value: "Fix the bug", caret: 7 });
    expect(insertTranscript("Fix the ", 8, 8, "bug")).toEqual({ value: "Fix the bug", caret: 11 });
  });

  it("replaces a selection and ignores empty text", () => {
    expect(insertTranscript("Fix that bug", 4, 8, "the").value).toBe("Fix the bug");
    expect(insertTranscript("abc", 1, 1, "   ")).toEqual({ value: "abc", caret: 1 });
  });
});

describe("dictation", () => {
  beforeEach(() => {
    resetSpeechAvailabilityForTests();
    window.localStorage.clear();
    fetchSpeechStatus.mockResolvedValue({ available: true });
    openMicCapture.mockResolvedValue(fakeMic());
    transcribeSpeech.mockResolvedValue({ text: "the login bug", language: "en", durationSec: 2 });
    closeMic.mockClear();
    transcribeSpeech.mockClear();
  });
  afterEach(() => {
    cleanup();
    frameListener = null;
  });

  it("hides the mic when the relay has no speech service", async () => {
    fetchSpeechStatus.mockResolvedValue({ available: false });
    render(<Harness />);
    await waitFor(() => expect(fetchSpeechStatus).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Voice input" })).toBeNull();
  });

  it("records, shows the meter and timer, then inserts the transcript at the caret", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Voice input" }));
    expect(await screen.findByRole("button", { name: "Stop and transcribe" })).toBeTruthy();
    expect(screen.getByRole("status", { name: /Recording 0:00/ })).toBeTruthy();

    speak(1.5);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    expect(closeMic).toHaveBeenCalled();
    expect(screen.getByText("Transcribing…")).toBeTruthy();

    await waitFor(() => expect(screen.getByLabelText("prompt").textContent).toBe("Fix the the login bug"));
    const [wav, language] = transcribeSpeech.mock.calls[0]! as [Blob, string];
    expect(language).toBe("en");
    expect(wav.type).toBe("audio/wav");
    expect(wav.size).toBe(44 + 1.5 * 16000 * 2);
    expect((await screen.findByRole("button", { name: "Voice input" })).hasAttribute("disabled")).toBe(false);
  });

  it("uses the chosen language and remembers it", async () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText("Voice language"), { target: { value: "vi" } });
    expect(window.localStorage.getItem("relay.voice.language")).toBe("vi");
    fireEvent.click(await screen.findByRole("button", { name: "Voice input" }));
    await screen.findByRole("button", { name: "Stop and transcribe" });
    speak(1);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    await waitFor(() => expect(transcribeSpeech).toHaveBeenCalled());
    expect(transcribeSpeech.mock.calls[0]![1]).toBe("vi");
  });

  it("cancel throws the recording away", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Voice input" }));
    await screen.findByRole("button", { name: "Cancel recording" });
    speak(2);
    fireEvent.click(screen.getByRole("button", { name: "Cancel recording" }));
    expect(closeMic).toHaveBeenCalled();
    expect(transcribeSpeech).not.toHaveBeenCalled();
    expect(screen.getByLabelText("prompt").textContent).toBe("Fix the");
  });

  it("says so when the clip is too short or nothing was recognized", async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Voice input" }));
    await screen.findByRole("button", { name: "Stop and transcribe" });
    speak(0.1);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    expect(screen.getByText(/too short/)).toBeTruthy();
    expect(transcribeSpeech).not.toHaveBeenCalled();

    transcribeSpeech.mockResolvedValue({ text: "", language: "en", durationSec: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    await screen.findByRole("button", { name: "Stop and transcribe" });
    speak(1);
    fireEvent.click(screen.getByRole("button", { name: "Stop and transcribe" }));
    expect(await screen.findByText(/No speech was recognized/)).toBeTruthy();
  });

  it("explains a blocked microphone", async () => {
    openMicCapture.mockRejectedValue(new MicAccessError("denied", "Microphone access is blocked."));
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Voice input" }));
    expect(await screen.findByText("Microphone access is blocked.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss voice error" }));
    expect(screen.queryByText("Microphone access is blocked.")).toBeNull();
  });

  it("shares the language across controls", () => {
    render(<VoiceLanguageSelect />);
    act(() => setVoiceLanguage("ja"));
    expect((screen.getByLabelText("Voice language") as HTMLSelectElement).value).toBe("ja");
  });
});
