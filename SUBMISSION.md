# Submission copy

Draft text for the Devpost submission form. Keep it in the repo so the wording and the code stay together.

---

## Short description (one line)

An oral exam you can phone: call a number, name a subject, and get examined out loud by an agent that marks your answers and pushes back where you are weak.

## Track

Track 1 — The Voice AI Agent.

## Inspiration

Revision is where people lie to themselves. Reading a chapter feels like knowing it. Explaining it out loud to something that interrupts you, disagrees, and asks "why does that follow?" is the only test that tells the truth.

Every study app is a screen. But the students this is built for — in India, revising for board exams, JEE, NEET, university papers — revise in fragments: on a bus, walking, with a phone in hand and no desk. A voice agent that examines them turns dead time into the one kind of practice that actually predicts a mark.

So: what if the exam came to you as a phone call?

## What it does

You dial the number. Viva answers and asks what to examine you on. You say "photosynthesis" or "class 12 physics, current electricity" or "the French Revolution". It asks its first question.

From there it is a real viva, not a quiz:

- **One question at a time**, spoken, answerable in under a minute, aimed at understanding rather than recall.
- **Every answer is marked** — correct, partial, wrong, or not attempted — with one thing you got right and the single most important thing that was missing.
- **It adapts within the call.** Three right answers and it goes a level harder. Two wrong and it walks back to the prerequisite and rebuilds.
- **It never gives the answer before an attempt.** "I don't know" earns a hint that narrows the question, not the answer.
- **It handles being talked over.** Barge in and it stops mid-sentence and keeps what you said.
- **It speaks Hindi, English, or the Hinglish mix** people actually revise in.
- **It ends with a report**: a score out of ten, the two things to revise, and a marked transcript at `/report/<callSid>` that you can read afterwards.
- **DTMF works as a control surface**: `1` repeats the question, `2` skips it, `0` stops and reads the score — useful on a bad line, and usable without speaking.

## How we built it

Twilio Conversation Relay does the hard part of a live call: speech recognition, speech synthesis, turn-taking and barge-in. The Worker behind it speaks the Conversation Relay WebSocket protocol directly — it consumes `setup`, `prompt`, `interrupt`, `dtmf` and `error` frames, and sends `text` tokens with `last` and `interruptible` set, plus a mid-call `language` switch when the caller changes language.

The examiner is one model call per turn returning strict JSON: the verdict, what to say, the next question, the weak area, and whether the examination is finished. The Worker enforces the rules the model can drift on — one question at a time, a hard stop after five questions, a spoken fallback if the model returns nonsense — and keeps the running tally that becomes the report.

Voice reach matters as much as voice quality, so the same Worker mints Twilio Voice SDK access tokens: judges can press **Call Viva** on the landing page and talk to it in the browser, with no phone number and no international call. `/call` triggers an outbound call instead, for anyone who prefers a real handset.

Design decisions that were deliberate:

- **The model runs on Workers AI by default.** No third-party key to leak, rotate or run out of, and it keeps the whole thing inside one deployable unit. Sarvam or any OpenAI-compatible endpoint drops in by environment variable.
- **No database.** Per-call state lives in the socket; the marked transcript goes to KV only if one is bound. Nothing to migrate, nothing to break while judges are testing it for three weeks.
- **Both entry points are signature-checked** — `X-Twilio-Signature` on the webhook and on the WebSocket handshake — so a stranger cannot drive the agent or run up a bill.
- **Failure is spoken.** A model error gets an apology and a retry, silence gets a nudge, and a caller is never left listening to nothing.

## Challenges

The Conversation Relay protocol is unforgiving in ways that only show up on a real call: a `prompt` arrives in fragments and only the frame with `last` should be answered; an `interrupt` mid-generation must cancel the turn in flight rather than queue behind it; and the first token has to go out fast or the caller hears dead air. Each of those is a line of code that exists because a test call exposed it.

The other honest challenge is restraint in the prompt. An examiner model wants to be helpful — it wants to teach, hint and summarise. The instructions had to be written to make it withhold, mark, and push, which is the opposite of what a chatbot is trained to do.

## What's next

- A student's own notes as the source, not just a subject name, so the viva follows their syllabus and their teacher's emphasis.
- A weekly scheduled call: the same five weak areas, revisited, scored, and tracked over time.
- A parent or teacher view of the reports, because the marked transcript is the useful artefact.

## Testing instructions (for judges)

1. Open the live demo link and type a subject — anything from "photosynthesis" to "the causes of the First World War".
2. Press **Call Viva**. Allow the microphone. Start talking: the first question comes within a couple of seconds.
3. Answer badly on purpose, then well; you will hear it change level.
4. Talk over it mid-sentence to test barge-in. Press `1` to have a question repeated, `0` to stop and hear the score.
5. After the call, the report page shows every question, what you said, and the mark.

No login, no payment, nothing to install. If the microphone is not available, `POST /call` with `{"to": "+1...", "topic": "..."}` places a real phone call instead.
