# Viva — an oral exam you can phone

Twilio Voice AI Hackathon 2027, Track 1 (The Voice AI Agent).

Most voice agents answer questions. Viva asks them. You call a number, name a subject, and it examines you out loud, one question at a time, marking each answer and adapting: a good answer takes you a level harder, a wrong one walks you back to the prerequisite. At the end it reads back a score out of ten and the two things to revise.

It exists because revision is where people lie to themselves. Reading notes feels like knowing them. Answering out loud, to something that pushes back, does not.

- **Live demo:** _filled in after deploy_ — open it, type a subject, press **Call Viva**. Judges can also dial the number or trigger an outbound call.
- **Report page:** `/report/<callSid>` — the marked transcript of a finished call.

## What Twilio does, and what we do

| Layer | Owner |
| --- | --- |
| Phone number, call leg, browser calling | Twilio Programmable Voice |
| Speech to text, text to speech, turn-taking, barge-in, DTMF | Twilio Conversation Relay |
| What to ask next, how to mark it, when to stop | this Worker |
| The examiner model | Workers AI, or Sarvam / any OpenAI-compatible endpoint |

The Worker speaks the Conversation Relay WebSocket protocol directly: it consumes `setup`, `prompt`, `interrupt`, `dtmf` and `error` frames, and sends `text` tokens with `last` and `interruptible` set, plus mid-call `language` switches when the caller changes language.

## Why it is not a chatbot on a phone line

- **It marks you.** Every answer gets a verdict (correct / partial / wrong / not attempted), one thing you got right, and the single most important thing missing. Those verdicts are the report at the end.
- **It adapts within the call.** Three correct in a row and it gets harder; two wrong and it finds the floor of what you do know and rebuilds.
- **It holds the floor.** It never gives the answer before an attempt. "I don't know" earns a narrowing hint, not the answer.
- **It works in Hindi and English**, including mixed Hinglish, because that is how the students it is for actually revise.
- **It handles being interrupted.** Barge-in aborts the in-flight turn instead of talking over you, and the caller's words are kept.
- **It never leaves silence.** A short filler goes out while the model thinks; a caller who says nothing for twenty seconds gets a nudge; a failed model call gets an apology and a retry, not dead air.
- **DTMF is a real control surface:** `1` repeats the question, `2` skips it, `0` stops and reads the score. Useful on a bad line and for accessibility.

## Run it

```bash
npm install
npx wrangler deploy
```

Bindings and variables (`wrangler.toml`):

| Name | Kind | What for |
| --- | --- | --- |
| `AI` | Workers AI binding | the examiner model, no external key needed |
| `VIVA_KV` | KV namespace | stores the marked transcript for `/report/:callSid` (optional) |
| `TWILIO_ACCOUNT_SID` | secret | outbound calls, webhook signature checks |
| `TWILIO_AUTH_TOKEN` | secret | webhook + WebSocket signature checks |
| `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` | secret | browser calling (Voice SDK access token) |
| `TWIML_APP_SID` | var | the TwiML app whose Voice URL is `/voice` |
| `VIVA_NUMBER` | var | the Twilio number callers dial |
| `SARVAM_API_KEY` | secret (optional) | use Sarvam instead of Workers AI |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | secret (optional) | any OpenAI-compatible endpoint |
| `HINDI_SCRIPT` | var (optional) | `latin` to speak Hindi in Latin script |

In the Twilio Console: accept the Predictive and Generative AI/ML Features Addendum (Voice → Settings → Privacy & Security), create a TwiML App with Voice URL `https://<worker>/voice`, and point the number at the same URL.

```bash
npm test        # a whole viva, a barge-in, a signature check, a token check — no phone needed
curl https://<worker>/health
```

## Endpoints

| Path | What |
| --- | --- |
| `GET /` | landing page with browser calling |
| `GET /health` | which LLM, whether Twilio and browser calling are configured |
| `GET /token?topic=` | Voice SDK access token (HS256, `voice.outgoing` grant) |
| `POST /voice` | TwiML: `<Connect><ConversationRelay url="wss://…/ws">` |
| `GET /ws` | the Conversation Relay WebSocket session |
| `POST /call` | `{to, topic}` — outbound-call trigger for judges |
| `GET /report/:callSid` | marked transcript, score, weak areas |
| `POST /api/turn` | text-mode harness: same examiner, no phone (used by tests) |

## Layout

```
worker.js            the whole service: router, examiner, relay session, pages
call.test.mjs        node --test: a whole viva, a barge-in, signatures, tokens — no phone needed
```

## Licence

MIT.
