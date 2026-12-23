# Demo video plan (under 3 minutes)

Rules: public on YouTube, under three minutes, judges need not watch past 3:00, and a live call must be visible in the first 10–15 seconds. So the video opens on a call already ringing, not on a title card.

## Shot list

| Time | On screen | Voice / text |
| --- | --- | --- |
| 0:00–0:12 | Browser on the landing page, subject typed ("class 12 physics, current electricity"), press **Call Viva**. Agent's first question audible. | Agent, live: "Right. Viva on current electricity. First question: why does a bulb get hot when current passes through it, but the wires do not?" |
| 0:12–0:30 | Caller answers, partly wrong. Agent marks it. | Agent: "Half right. You said energy is lost, but you did not say where it goes." Then the follow-up question. |
| 0:30–0:50 | Caller answers well. Agent goes harder. | Overlay text: *three right in a row → harder* |
| 0:50–1:05 | Caller talks over the agent mid-sentence; it stops and responds to the interruption. | Overlay: *barge-in: the turn in flight is cancelled, not queued* |
| 1:05–1:20 | Caller says "I don't know" — the agent narrows the question instead of answering it. | Overlay: *never gives the answer before the attempt* |
| 1:20–1:35 | Caller switches to Hindi mid-call; the agent follows. | Overlay: *language follows the caller, mid-call* |
| 1:35–1:50 | Caller presses `1`; the question repeats. Presses `0`. | Overlay: *DTMF: 1 repeat, 2 skip, 0 stop* |
| 1:50–2:10 | Agent reads the closing score and the two things to revise. | |
| 2:10–2:30 | Report page: every question, what was said, the marks. | Voice-over: what the report is for. |
| 2:30–2:50 | Architecture: one slide, Twilio Conversation Relay ⇄ Worker ⇄ model, plus the phone/browser/outbound entry points. | Voice-over: why Conversation Relay, why no database. |

## Recording notes

- Record the call and the screen together so the audio is the real call, not a re-enactment. Judges can tell.
- Use a decent headset; a laptop mic makes the agent sound worse than it is.
- Record two or three takes and cut the best turn from each — but never splice audio across a turn.
- Do not cut the silence at the start of a turn to zero: showing real latency is more convincing than hiding it.
- No background music under the call audio.
- Upload as public, title it "Viva — an oral exam you can phone (Twilio Voice AI Hackathon)", and put the link in the submission form.
