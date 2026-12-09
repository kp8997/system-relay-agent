# 47 — Voice conversation with the agent

Follow-up to plan 46 (voice input).

## Problem
Dictation still means tapping, reading and tapping Send. Hands-free use (walking, cooking, away
from the screen) needs a back-and-forth by voice: speak, the agent works, the reply is read
aloud, and you speak again. It has to work for both agents, Antigravity and Claude Code.

## What is possible
- **A real-time voice stream with the agent is not.** Both agents talk ACP, which only carries
  text. Neither the `agy` nor the `claude-agent-acp` adapter takes or returns audio. Their turns
  also run for seconds to minutes (tools, edits, tests), so there is nothing to interrupt
  mid-sentence the way a speech-to-speech model allows.
- **A turn-by-turn voice loop around the agent is possible.** It is built only on what both
  agents already share (prompts, `turn_done`, approvals, questions), so it behaves the same for
  either agent and needs no server change beyond plan 46's speech-to-text.

## Decision
- A waveform icon next to the mic in the prompt box starts **voice mode**. A panel takes the
  composer's place. The chat above keeps streaming as usual: tool calls, approvals, the reply.
- **Loop.** listening → hearing → transcribing → *sent as a normal prompt* → waiting → speaking →
  listening.
  - **End of speech.** `UtteranceDetector` measures energy against a noise floor that adapts to the
    room: speech starts after 120 ms above the floor and ends after a 1.1 s pause. It keeps
    350 ms from before the start and cuts at 60 s. Sounds under 300 ms (a cough, a click) are
    dropped. **Send now** ends it at once.
  - **Transcription** is plan 46's relay endpoint, in the language from the voice picker. With
    Auto, the detected language is also used for the voice that reads the reply.
  - **Reply.** When the turn ends with a new assistant message, it is read aloud. Markdown becomes
    speech: code blocks, tables and relay-question forms are named ("there's a code block on
    screen"), links keep their text, URLs and long paths are not spelled out. It is capped at
    about 900 characters ("The rest is on screen."), read in sentence chunks with a watchdog
    (Chrome drops `end` events on long utterances), and uses the best installed voice for the
    language. **Skip** stops it and listens again.
  - **Approvals and questions** pause the loop. It says "<agent> needs you. Check the screen."
    and carries on once they are answered. A failed turn is read out, then it listens again.
  - **Stop <agent>** cancels the running turn.
- **iOS details.**
  - The first `speechSynthesis.speak()` and the AudioContext are both started inside the tap
    that opens voice mode.
  - While a reply is read or the agent works, the mic tracks are stopped but the AudioContext
    is kept (`suspendInput`/`resumeInput`). iOS then plays speech on the loudspeaker at full
    volume, not the earpiece, and the mic comes back without another tap.
  - The screen is kept awake (Wake Lock) while voice mode is on.
  - Going to the background pauses listening, since iOS mutes the mic there. So do 3 quiet
    minutes.
- Changing session or tapping ✕ ends voice mode and releases the mic.

## Not done
- Talking over the reply to interrupt it (barge-in). With the speaker this close to the mic,
  echo would trigger it, so Skip is a tap.
- Cloud or neural text-to-speech. Replies use the device's own voices. On iOS, "Enhanced" and
  "Premium" voices installed in Settings → Accessibility → Spoken Content are picked first.
