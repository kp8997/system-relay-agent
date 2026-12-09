/**
 * Plan 47: finds where a spoken turn starts and ends in a live mic stream, so voice conversation
 * mode can send what you said without a tap.
 *
 * Energy-based, with a noise floor that adapts to the room: speech starts when the level stays
 * above the floor for a moment, and ends after a pause. A short pre-roll keeps the first syllable.
 */

export interface UtteranceDetectorOptions {
  sampleRate: number;
  /** Level must stay above the start threshold this long to count as speech. */
  startMs?: number;
  /** A pause this long ends the utterance. */
  endSilenceMs?: number;
  /** Audio kept from before the start. */
  preRollMs?: number;
  /** Utterances are cut here even without a pause. */
  maxMs?: number;
  /** Shorter speech (a cough, a click) is dropped. */
  minSpeechMs?: number;
}

export type UtteranceEvent =
  | { type: "speech_start" }
  | { type: "utterance"; samples: Float32Array; durationMs: number }
  | { type: "discarded" };

const MIN_START_RMS = 0.012;
const MIN_END_RMS = 0.007;

export class UtteranceDetector {
  private readonly sampleRate: number;
  private readonly startMs: number;
  private readonly endSilenceMs: number;
  private readonly preRollSamples: number;
  private readonly maxSamples: number;
  private readonly minSpeechMs: number;

  private noiseFloor = 0.004;
  private speaking = false;
  private aboveMs = 0;
  private silenceMs = 0;
  private speechMs = 0;
  private preRoll: Float32Array[] = [];
  private preRollLength = 0;
  private captured: Float32Array[] = [];
  private capturedLength = 0;

  constructor(options: UtteranceDetectorOptions) {
    this.sampleRate = options.sampleRate;
    this.startMs = options.startMs ?? 120;
    this.endSilenceMs = options.endSilenceMs ?? 1100;
    this.preRollSamples = Math.round(((options.preRollMs ?? 350) / 1000) * options.sampleRate);
    this.maxSamples = Math.round(((options.maxMs ?? 60_000) / 1000) * options.sampleRate);
    this.minSpeechMs = options.minSpeechMs ?? 300;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  get startThreshold(): number {
    return Math.max(MIN_START_RMS, this.noiseFloor * 3);
  }

  get endThreshold(): number {
    return Math.max(MIN_END_RMS, this.noiseFloor * 2);
  }

  reset(): void {
    this.speaking = false;
    this.aboveMs = 0;
    this.silenceMs = 0;
    this.speechMs = 0;
    this.preRoll = [];
    this.preRollLength = 0;
    this.captured = [];
    this.capturedLength = 0;
  }

  /** Feeds one block of samples; returns what happened, if anything. */
  push(samples: Float32Array, rms: number): UtteranceEvent | null {
    const blockMs = (samples.length / this.sampleRate) * 1000;

    if (!this.speaking) {
      this.keepPreRoll(samples);
      if (rms >= this.startThreshold) {
        this.aboveMs += blockMs;
        if (this.aboveMs >= this.startMs) {
          this.speaking = true;
          this.silenceMs = 0;
          this.speechMs = this.aboveMs;
          this.captured = this.preRoll;
          this.capturedLength = this.preRollLength;
          this.preRoll = [];
          this.preRollLength = 0;
          return { type: "speech_start" };
        }
      } else {
        this.aboveMs = 0;
        // Learn the room's noise from what isn't speech (slowly, and only from quiet blocks).
        this.noiseFloor = this.noiseFloor * 0.95 + Math.min(rms, 0.05) * 0.05;
      }
      return null;
    }

    this.captured.push(samples);
    this.capturedLength += samples.length;
    if (rms >= this.endThreshold) {
      this.silenceMs = 0;
      this.speechMs += blockMs;
    } else {
      this.silenceMs += blockMs;
    }

    if (this.silenceMs >= this.endSilenceMs || this.capturedLength >= this.maxSamples) {
      const event = this.finishUtterance();
      return event;
    }
    return null;
  }

  /** Ends the current utterance now (for a "Done talking" tap). */
  flush(): UtteranceEvent | null {
    if (!this.speaking) {
      return null;
    }
    return this.finishUtterance();
  }

  private finishUtterance(): UtteranceEvent {
    const speechMs = this.speechMs;
    const samples = joinBlocks(this.captured, this.capturedLength);
    this.reset();
    if (speechMs < this.minSpeechMs) {
      return { type: "discarded" };
    }
    return {
      type: "utterance",
      samples,
      durationMs: Math.round((samples.length / this.sampleRate) * 1000)
    };
  }

  private keepPreRoll(samples: Float32Array): void {
    this.preRoll.push(samples);
    this.preRollLength += samples.length;
    while (this.preRoll.length > 1 && this.preRollLength - this.preRoll[0]!.length >= this.preRollSamples) {
      this.preRollLength -= this.preRoll.shift()!.length;
    }
  }
}

function joinBlocks(blocks: readonly Float32Array[], total: number): Float32Array {
  const out = new Float32Array(total);
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}
