/**
 * Plan 47: reads agent replies aloud with the browser's speech synthesis (on-device on iOS,
 * macOS, Android and Windows). Replies are Markdown with code, so they are turned into
 * something worth listening to first.
 */

/** Longest stretch read aloud; the rest stays on screen. */
export const MAX_SPOKEN_CHARS = 900;
const ON_SCREEN_NOTE = "The rest is on screen.";

/**
 * Markdown → plain sentences: code blocks and tables are named, not read; links keep their text;
 * URLs, paths and formatting marks are dropped.
 */
export function toSpeakableText(markdown: string, maxChars = MAX_SPOKEN_CHARS): string {
  let text = markdown.replace(/\r\n/g, "\n");
  // A relay-question form (plan 13) is answered by tapping, so only say that it's there.
  text = text.replace(/```relay-question[\s\S]*?(```|$)/g, "\n(There are choices on screen.)\n");
  text = text.replace(/```[\s\S]*?(```|$)/g, "\n(There's a code block on screen.)\n");
  text = text.replace(/^\s*\|.*\|\s*$/gm, (line, offset: number, whole: string) => {
    const previous = whole.slice(0, offset).trimEnd().split("\n").at(-1) ?? "";
    return /^\s*\|.*\|\s*$/.test(previous) ? "" : "(There's a table on screen.)";
  });
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/https?:\/\/\S+/g, "a link");
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) =>
    /[/\\]/.test(code) && code.length > 24 ? "a file path" : code
  );
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s*>\s?/gm, "");
  text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/gm, "");
  text = text.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, "");
  text = text.replace(/(\*\*|__)(.+?)\1/g, "$2");
  text = text.replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2");
  text = text.replace(/~~(.+?)~~/g, "$1");
  text = text.replace(/<[^>]+>/g, "");
  // Lines become sentences.
  text = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => (/[.!?:;)]$/.test(line) ? line : `${line}.`))
    .join(" ");
  text = text.replace(/\s+/g, " ").trim();
  // Two notes in a row say the same thing once.
  text = text.replace(/(\(There's a code block on screen\.\)\s*){2,}/g, "(There are code blocks on screen.) ");

  if (text.length <= maxChars) {
    return text;
  }
  const cut = text.slice(0, maxChars);
  const lastStop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  const kept = lastStop > maxChars * 0.4 ? cut.slice(0, lastStop + 1) : `${cut.slice(0, cut.lastIndexOf(" "))}…`;
  return `${kept} ${ON_SCREEN_NOTE}`;
}

/**
 * Splits text into chunks of whole sentences up to `maxChars`. Chrome stops speaking a long
 * utterance after ~15 s, and short chunks let Skip react at once.
 */
export function splitForSpeech(text: string, maxChars = 220): string[] {
  const sentences = text.match(/[^.!?…]+(?:[.!?…]+["')\]]*|$)\s*/g) ?? [text];
  const chunks: string[] = [];
  let current = "";
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = "";
      }
      // Very long sentence: break at commas, then spaces.
      let rest = sentence;
      while (rest.length > maxChars) {
        const window = rest.slice(0, maxChars);
        const at = Math.max(window.lastIndexOf(", "), window.lastIndexOf(" "));
        const cutAt = at > maxChars * 0.3 ? at + 1 : maxChars;
        chunks.push(rest.slice(0, cutAt).trim());
        rest = rest.slice(cutAt).trim();
      }
      current = rest;
      continue;
    }
    if (current && current.length + 1 + sentence.length > maxChars) {
      chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Picks the nicest installed voice for a language ("en", "vi"…). */
export function pickVoice(
  voices: readonly SpeechSynthesisVoice[],
  language: string | null
): SpeechSynthesisVoice | null {
  const wanted = (language ?? "en").toLowerCase();
  const matching = voices.filter((voice) => voice.lang.toLowerCase().replace("_", "-").startsWith(wanted));
  if (matching.length === 0) {
    return null;
  }
  const score = (voice: SpeechSynthesisVoice) => {
    const name = voice.name.toLowerCase();
    let value = 0;
    if (/premium|enhanced|natural|neural/.test(name)) value += 4;
    if (/google|samantha|siri|ava|zoe|allison/.test(name)) value += 2;
    if (voice.localService) value += 1;
    if (voice.default) value += 1;
    if (wanted === "en" && voice.lang.toLowerCase().startsWith("en-us")) value += 1;
    return value;
  };
  return [...matching].sort((a, b) => score(b) - score(a))[0] ?? null;
}

export function canSpeak(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
}

/**
 * iOS only lets a page speak after its first utterance started inside a tap. Call this from the
 * tap that turns voice mode on.
 */
export function unlockSpeech(): void {
  if (!canSpeak()) return;
  try {
    const silent = new SpeechSynthesisUtterance(" ");
    silent.volume = 0;
    window.speechSynthesis.speak(silent);
  } catch {
    // Nothing to unlock.
  }
}

export interface SpeakHandle {
  /** Resolves when everything was said, or when stopped. */
  done: Promise<"finished" | "stopped">;
  stop: () => void;
}

/**
 * Speaks `text` chunk by chunk. Each chunk has a watchdog: some browsers never fire `end`
 * (or speak nothing when no voice is installed), so a chunk is given up on after its expected
 * length plus a margin and the next one starts.
 */
export function speakText(
  text: string,
  { language, onChunk }: { language: string | null; onChunk?: (chunk: string, index: number) => void }
): SpeakHandle {
  let stopped = false;
  let resolveDone: (value: "finished" | "stopped") => void = () => {};
  const done = new Promise<"finished" | "stopped">((resolve) => {
    resolveDone = resolve;
  });
  if (!canSpeak() || !text.trim()) {
    resolveDone("finished");
    return { done, stop: () => {} };
  }
  const synth = window.speechSynthesis;
  const chunks = splitForSpeech(text);
  const voice = pickVoice(synth.getVoices(), language);
  let timer: number | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const speakChunk = (index: number) => {
    if (stopped) return;
    if (index >= chunks.length) {
      resolveDone("finished");
      return;
    }
    const chunk = chunks[index]!;
    onChunk?.(chunk, index);
    const utterance = new SpeechSynthesisUtterance(chunk);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else if (language && language !== "auto") {
      utterance.lang = language;
    }
    utterance.rate = 1.05;
    let advanced = false;
    const next = () => {
      if (advanced) return;
      advanced = true;
      clearTimer();
      speakChunk(index + 1);
    };
    utterance.onend = next;
    utterance.onerror = next;
    // ~14 characters a second at rate 1, plus room for a slow start.
    timer = window.setTimeout(next, 4000 + (chunk.length / 14) * 1000 * 1.6);
    synth.speak(utterance);
  };

  synth.cancel();
  speakChunk(0);

  return {
    done,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearTimer();
      synth.cancel();
      resolveDone("stopped");
    }
  };
}
