# 46 — Voice input for the prompt

## Problem
Typing long prompts on an iPhone or iPad is slow. The composer needs a mic button that turns
speech into prompt text, and it must work for both agents (Antigravity and Claude Code) and in the
iOS home-screen app, which is how the relay is mostly used.

## Options considered
- **Web Speech API (`SpeechRecognition`).** No server work, but WebKit doesn't offer it in
  home-screen web apps (WebKit bug 225298: it starts and then never fires a result), and Firefox
  lacks it. It would fail on the main device, so it was ruled out.
- **A cloud speech API.** The relay has no key for one. Claude has no speech-to-text API, and the
  agy OAuth token is for the agent, not a general Gemini key. It would also send audio outside the
  VM.
- **whisper.cpp on the VM (chosen).** Open source, runs on the Arm64 host's CPU, and handles many
  languages. Audio never leaves the VM.

## Decision
- A new **`relay-speech`** container runs whisper.cpp's `whisper-server` (pinned `v1.9.6`, built
  natively on the VM with NEON and dot-product kernels) with the multilingual **`small` model,
  8-bit** (`ggml-small-q8_0.bin`, 264 MB, SHA-256 checked at build time).
- It listens on a **Unix socket** in the `system-relay-speech` volume, which only the relay also
  mounts. The container runs with `network_mode: none`, a read-only root, no capabilities, 1 GB
  memory and up to 3 CPUs (`SPEECH_CPUS`).
- The relay adds `GET /api/speech` (`{ available }`, true when the socket exists) and
  `POST /api/speech/transcribe?language=<code>`. The body is a WAV, capped at 2 minutes. The
  relay checks the format (16 kHz, mono, 16-bit PCM), then forwards it as multipart to
  `/inference`. `SPEECH_SOCKET` (empty = off) and `SPEECH_TIMEOUT_MS` configure it.
- **Speed.** The Whisper encoder always works on a 30 s window. The relay sets `audio_ctx` to
  the clip's length (50 frames per second plus a margin, full window from about 26 s). Measured on
  the Ampere host with 2 cores: an 11 s clip took 16 s with the full window, 3 s with a sized
  window. Auto-detecting the language costs one extra pass (7.5 s), so the language is a
  setting: English by default, Vietnamese, Auto-detect and a few others. It is stored per device.
- **Browser recording.** An AudioWorklet captures raw PCM (not MediaRecorder, which gives AAC on
  iOS and WebM elsewhere). The browser averages it down to 16 kHz and writes the WAV itself, so
  the server needs no ffmpeg. The same samples drive a live level meter. The AudioContext is
  created inside the tap, which iOS requires.
- **UI.** A mic icon sits inside the prompt box, next to the full-screen button, so the toolbar
  doesn't wrap to a second row on a phone and the mic stays reachable when read mode folds the
  composer. The full-screen editor has one too, next to Done. While recording, a bar covers the
  prompt text: a pulsing dot, the time, a scrolling waveform, Cancel (✕) and Done (✓). Then it shows
  "Transcribing…". It overlays the text instead of taking space, so nothing around it moves (a
  first version put a pill in the toolbar and wrapped it to three rows on an iPhone). The text goes in at the caret, with spaces added where needed. It is
  never sent automatically, so you can fix it first. Recording stops by itself at 2 minutes, and
  also when the app goes to the background, since iOS mutes the mic then. What was said up to
  that point is kept. A blocked mic, a clip too short to hold a word, or nothing recognised each
  show a short notice. The mic is hidden when the relay has no speech service. The
  "Voice: <language>" picker sits with the composer's other options.
- Whisper's non-speech markers (`[BLANK_AUDIO]`, `(music)`) are removed from the text.

## Not done
- Streaming partial text while you talk. whisper.cpp's server works on whole clips, and each
  clip transcribes in a few seconds.
- Voice for task PRDs and notes. They can reuse the same `useDictation` hook later.
