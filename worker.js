/**
 * Viva — the oral exam you can fail, as a phone number.
 *
 * A Cloudflare Worker that answers a real phone call through Twilio
 * Conversation Relay, examines the caller out loud on a subject they name,
 * marks each answer, and adapts: harder after a good answer, back to basics
 * after a bad one. At the end it reads back a score and what to revise.
 *
 * Twilio surface used:
 *   - <Connect><ConversationRelay> (TwiML)  -> Twilio does STT/TTS/turn-taking
 *   - Conversation Relay WebSocket protocol  -> setup / prompt / interrupt / dtmf
 *   - Programmable Voice REST API            -> outbound-call trigger
 *   - Voice JavaScript SDK access token      -> judges can call from a browser
 *
 * LLM: Workers AI by default (no external key). Sarvam or OpenAI-compatible
 * endpoint if SARVAM_API_KEY / LLM_BASE_URL is set.
 *
 * Author: Harshit Shrivastav. MIT licensed.
 */

const VERSION = "0.1.0";
const MAX_QUESTIONS = 5;

/* ------------------------------------------------------------------ *
 * The examiner's instructions
 * ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `You are Viva, an oral examiner on a live phone call. You examine one person at a time, out loud, on a subject they name. You are the reason they revise.

HOW YOU EXAMINE
- One question at a time. Never two.
- Ask questions that can be answered out loud in under a minute and that test understanding, not trivia: why something happens, what happens if you change one thing, how two things differ, where an idea breaks. Not dates, not definitions recited back.
- Every spoken turn is under 45 words. No lists, no markdown, no stage directions, no emoji. Write numbers as words and symbols out ("H two O", "ten to the minus three").
- After each answer: one short phrase for the verdict, one thing they actually got right, and the single most important thing that was wrong or missing. Be specific about the science, never vague praise.
- If the answer was partial, probe the same idea once more from a different angle before moving on. If it was correct, go one level harder. If it was wrong, step back to the simpler prerequisite and rebuild.
- Never give the answer before they attempt it. If they say they don't know, give a hint that narrows the question, not the answer.
- Three good answers in a row: get harder. Two bad ones: get gentler and find the floor of what they do know.
- If they change the subject, follow them. If they ask to stop, stop and give the summary.

HOW YOU SOUND
- Warm, dry, a little strict. Like a good examiner who wants them to pass.
- Short sentences. Natural speech. You may say "right", "hmm", "go on".
- Language: reply in the language the caller used. Hindi -> Hindi in Devanagari. Mixed Hindi and English -> mix the same way they did.

WHAT YOU RETURN
Return only JSON, no prose around it:
{"verdict":"correct"|"partial"|"wrong"|"unknown",
 "say":"<everything you speak next, in one turn, under 45 words, ending with your next question>",
 "question":"<the next question on its own, for the record; empty when you are finishing>",
 "weak_area":"<two or three words naming the concept that was shaky, or empty>",
 "done":true|false}

"say" is read aloud exactly as written, so it must contain the verdict, the correction, and the next question together, in that order, and must not repeat the question twice.

Set "done" to true only when you are giving the closing summary: the caller asked to stop, or you have asked ${MAX_QUESTIONS} questions. In the closing turn, "say" holds the score out of ten, the two things to revise, and one line to send them off. "question" is empty and "done" is true.`;

function systemPrompt(env) {
  const hindi = env.HINDI_SCRIPT === "latin"
    ? "\n- If you speak Hindi, write it in Latin script (Hinglish), because the voice reads Devanagari badly."
    : "";
  return SYSTEM_PROMPT + hindi;
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const html = (body, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);

const isHindi = (lang = "") => /^hi/i.test(lang);

function newSession(topic = "", lang = "en-IN") {
  return {
    id: crypto.randomUUID(),
    topic: topic || "",
    lang,
    asked: 0,
    tally: { correct: 0, partial: 0, wrong: 0, unknown: 0 },
    log: [],            // {q, a, verdict, weak}
    weak: [],
    startedAt: Date.now(),
  };
}

/* ------------------------------------------------------------------ *
 * LLM adapters. One interface: llm(env, messages) -> text
 * ------------------------------------------------------------------ */

/** Workers AI returns different shapes per model; normalise to a string. */
export function readModelText(out) {
  if (typeof out === "string") return out;
  if (!out) return "";
  if (typeof out.response === "string") return out.response;
  if (typeof out.text === "string") return out.text;
  const choice = out.choices?.[0];
  if (typeof choice?.message?.content === "string") return choice.message.content;
  if (typeof choice?.delta?.content === "string") return choice.delta.content;
  if (typeof out.result?.response === "string") return out.result.response;
  return JSON.stringify(out).slice(0, 4000);
}

async function llm(env, messages, { maxTokens = 420, temperature = 0.5 } = {}) {
  // 1. Sarvam (OpenAI-compatible). Best Hinglish; used when a key is present.
  if (env.SARVAM_API_KEY) {
    const base = env.LLM_BASE_URL || "https://api.sarvam.ai/v1";
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "api-subscription-key": env.SARVAM_API_KEY },
      body: JSON.stringify({
        model: env.SARVAM_MODEL || "sarvam-105b",
        messages,
        temperature,
        max_tokens: maxTokens,
      }),
    });
    if (!r.ok) throw new Error(`sarvam ${r.status}: ${clip(await r.text(), 200)}`);
    const d = await r.json();
    return d?.choices?.[0]?.message?.content ?? "";
  }

  // 2. Any OpenAI-compatible endpoint.
  if (env.LLM_BASE_URL && env.LLM_API_KEY) {
    const r = await fetch(`${env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.LLM_API_KEY}` },
      body: JSON.stringify({ model: env.LLM_MODEL, messages, temperature, max_tokens: maxTokens }),
    });
    if (!r.ok) throw new Error(`llm ${r.status}: ${clip(await r.text(), 200)}`);
    const d = await r.json();
    return d?.choices?.[0]?.message?.content ?? "";
  }

  // 3. Workers AI — no external key at all.
  if (env.AI) {
    const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages,
      temperature,
      max_tokens: maxTokens,
    });
    return readModelText(out);
  }

  throw new Error("no LLM configured: set AI binding, SARVAM_API_KEY, or LLM_BASE_URL");
}

/** Pull the first JSON object out of a model reply and coerce it into shape. */
function parseTurn(raw) {
  let text = String(raw || "").trim();
  text = text.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  let obj = null;
  try {
    obj = JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try { obj = JSON.parse(m[0]); } catch { obj = null; }
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const verdict = ["correct", "partial", "wrong", "unknown"].includes(obj.verdict) ? obj.verdict : "unknown";
  const say = clip(String(obj.say || "").replace(/\s+/g, " ").trim(), 700);
  const next = clip(String(obj.question ?? obj.next_question ?? "").replace(/\s+/g, " ").trim(), 300);
  return {
    verdict,
    say,
    next_question: next,
    weak_area: clip(String(obj.weak_area || "").trim(), 60),
    done: Boolean(obj.done),
  };
}

/** Read a prose reply as a spoken turn when the model ignored the JSON contract. */
export function salvageTurn(raw, closing) {
  let text = String(raw || "").replace(/```[a-z]*/gi, "").trim();
  if (!text) return null;
  text = text.replace(/^\{?\s*"?say"?\s*:\s*"?/i, "").replace(/[",}]+$/, "").trim();
  if (text.length < 8) return null;
  const sentences = text.split(/(?<=\?)\s+/);
  const question = sentences.length > 1 ? sentences.pop().trim() : "";
  const say = sentences.join(" ").trim() || (question ? "" : text);
  if (!say && !question) return null;
  // A salvaged turn is only worth speaking if it actually asks something,
  // unless we are closing the examination.
  if (!closing && !question) return null;
  return {
    verdict: "unknown",
    // The prose already contains the question, so speak it whole and keep the
    // question separately only for the transcript.
    say: clip(text, 700),
    next_question: "",
    logQuestion: closing ? "" : clip(question, 300),
    weak_area: "",
    done: Boolean(closing),
  };
}

/* ------------------------------------------------------------------ *
 * One examination turn: caller said something, what do we say back?
 * ------------------------------------------------------------------ */

export async function examinerTurn({ session, utterance, lang, env, callLLM = llm }) {
  const s = session;
  if (lang) s.lang = lang;

  // First utterance names the subject; there is no answer to mark yet.
  const namingTopic = !s.topic;

  const history = s.log
    .slice(-4)
    .map((e) => `Q: ${e.q}\nCaller: ${e.a}\nYour verdict: ${e.verdict}${e.weak ? ` (weak: ${e.weak})` : ""}`)
    .join("\n");

  const user = namingTopic
    ? `The call just connected. The caller wants to be examined on: "${clip(utterance, 200)}".
Ask your first question on that subject. verdict is "unknown", next_question is that question, done is false.
Keep "say" to one short sentence that confirms the subject and asks the first question.`
    : `Subject: ${s.topic}
Questions asked so far: ${s.asked} of ${MAX_QUESTIONS}.
${history ? `Recent exchange:\n${history}\n` : ""}
The caller just answered: "${clip(utterance, 800)}"

Mark that answer and give the next question. done is ${s.asked >= MAX_QUESTIONS ? "true — this is the closing summary" : "false"}.`;

  const messages = [
    { role: "system", content: systemPrompt(env) },
    { role: "user", content: user },
  ];

  let turn = null;
  let lastError = "";
  for (let attempt = 0; attempt < 2 && !turn; attempt++) {
    try {
      const raw = await callLLM(env, messages, { maxTokens: 700, temperature: attempt === 0 ? 0.5 : 0.2 });
      turn = parseTurn(raw);
      if (!turn) {
        lastError = "unparseable: " + clip(String(raw || "").replace(/\s+/g, " "), 180);
        // Last resort: keep the call alive by reading the model's prose as speech
        // and taking its last question as the next question.
        const salvaged = salvageTurn(raw, s.asked >= MAX_QUESTIONS);
        if (salvaged) turn = salvaged;
      }
    } catch (e) {
      lastError = String(e.message || e);
    }
  }

  if (!turn) {
    // Graceful degradation: never leave a caller in silence.
    return {
      ok: false,
      error: lastError,
      reply: s.asked
        ? "Sorry, my end dropped that. Say your answer once more, or press one to hear the question again."
        : "Sorry, I did not catch the subject. Tell me the topic once more.",
      session: s,
      turn: null,
    };
  }

  // Bookkeeping
  if (!namingTopic) {
    s.tally[turn.verdict] = (s.tally[turn.verdict] || 0) + 1;
    const last = s.log[s.log.length - 1];
    if (last) {
      last.a = clip(utterance, 500);
      last.verdict = turn.verdict;
      last.weak = turn.weak_area;
    }
    if (turn.weak_area && turn.verdict !== "correct" && !s.weak.includes(turn.weak_area)) {
      s.weak.push(turn.weak_area);
    }
    s.asked += 1;
  } else {
    s.topic = clip(utterance, 120);
  }

  const asked = turn.next_question || turn.logQuestion || "";
  if (asked) {
    s.log.push({ q: asked, a: "", verdict: "", weak: "" });
  }

  // "say" is what gets read aloud and is supposed to end on the question. Only
  // append the separate question field when the model left it out of "say".
  const saysQuestion = /\?/.test(turn.say || "");
  const spoken = saysQuestion || !turn.next_question
    ? turn.say
    : [turn.say, turn.next_question].filter(Boolean).join(" ");
  return { ok: true, reply: spoken || turn.say, session: s, turn };
}

/** Human-readable score, used in the closing report. */
export function score(session) {
  const marked = session.tally.correct + session.tally.partial + session.tally.wrong + session.tally.unknown;
  if (!marked) return null;
  const points = session.tally.correct * 2 + session.tally.partial;
  const outOf = marked * 2;
  return { points, outOf, ten: Math.round((points / outOf) * 10 * 10) / 10, marked, ...session.tally };
}

/* ------------------------------------------------------------------ *
 * Twilio Voice SDK access token (HS256 JWT)
 * ------------------------------------------------------------------ */

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const b64urlStr = (s) => b64url(new TextEncoder().encode(s));

export async function accessToken(env, identity, ttlSeconds = 3600) {
  const { TWILIO_API_KEY_SID: keySid, TWILIO_API_KEY_SECRET: keySecret, TWILIO_ACCOUNT_SID: accountSid } = env;
  if (!keySid || !keySecret || !accountSid) throw new Error("TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET / TWILIO_ACCOUNT_SID missing");

  const now = Math.floor(Date.now() / 1000);
  const header = { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" };
  const payload = {
    jti: `${keySid}-${now}`,
    iss: keySid,
    sub: accountSid,
    iat: now,
    exp: now + ttlSeconds,
    grants: {
      identity,
      voice: {
        incoming: { allow: false },
        outgoing: { application_sid: env.TWIML_APP_SID },
      },
    },
  };
  const data = `${b64urlStr(JSON.stringify(header))}.${b64urlStr(JSON.stringify(payload))}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(keySecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return `${data}.${b64url(sig)}`;
}

/* ------------------------------------------------------------------ *
 * Twilio webhook signature check (X-Twilio-Signature, HMAC-SHA1)
 * ------------------------------------------------------------------ */

export async function validTwilioSignature({ url, params = {}, signature, authToken }) {
  if (!authToken) return true; // not configured: caller opted out
  if (!signature) return false;
  let data = url;
  for (const k of Object.keys(params).sort()) data += k + params[k];
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

/* ------------------------------------------------------------------ *
 * Conversation Relay: one live call
 * ------------------------------------------------------------------ */

export function relaySession(ws, env, ctx) {
  const session = newSession("", "en-IN");
  let booted = false;

  let speaking = false;      // are we mid-utterance?
  let aborted = false;       // caller interrupted us
  let silenceTimer = null;
  let closed = false;

  const send = (obj) => {
    if (closed) return;
    try { ws.send(JSON.stringify(obj)); } catch { /* socket already gone */ }
  };

  /** Speak one turn. Splits into two messages so barge-in can cut the tail. */
  const say = (text, { interruptible = true } = {}) => {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return;
    speaking = true;
    aborted = false;
    send({ type: "text", token: clean, last: true, interruptible, preemptible: true });
  };

  /** Short filler while the model thinks, so the line is never silent. */
  const ack = (hindi) => say(hindi ? "Haan, ek second." : "Right, let me think.", { interruptible: true });

  const armSilence = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (closed || speaking) return;
      say(
        isHindi(session.lang)
          ? "Main sun raha hoon. Jawaab do, ya ek dabaao sawaal dohraane ke liye."
          : "I'm still here. Answer when you're ready, or press one and I'll repeat the question.",
      );
      armSilence();
    }, 20000);
  };

  const finish = async (reason) => {
    closed = true;
    clearTimeout(silenceTimer);
    try { ws.close(1000, reason || "done"); } catch { /* already closed */ }
    await saveReport(env, session);
  };

  const handle = async (utterance, lang, { ackFirst = true } = {}) => {
    if (isHindi(lang) !== isHindi(session.lang)) {
      session.lang = lang || session.lang;
      send({ type: "language", ttsLanguage: isHindi(session.lang) ? "hi-IN" : "en-IN" });
    }
    speaking = false;
    if (ackFirst) ack(isHindi(session.lang));

    const res = await examinerTurn({ session, utterance, lang, env });
    if (aborted) {
      // The caller talked over us; keep what they said for the next turn.
      return;
    }
    if (!res.ok) {
      say(res.reply);
      armSilence();
      return;
    }
    say(res.reply);
    if (res.turn?.done) {
      await saveReport(env, session);
      setTimeout(() => finish("summary"), 1500);
    } else {
      armSilence();
    }
  };

  ws.addEventListener("message", async (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }

    switch (msg.type) {
      case "setup": {
        // Twilio opens every Conversation Relay socket with this frame.
        if (booted) break;
        booted = true;
        session.callSid = msg.callSid || null;
        session.from = msg.from || null;
        const topic = String(msg.customParameters?.topic || "").trim();
        const lang = msg.customParameters?.lang || "en-IN";
        session.lang = lang;
        if (topic) {
          // The browser caller already named the subject; the TwiML greeting
          // said it back, so go straight to the first question.
          await handle(`I want to be examined on ${topic}`, lang, { ackFirst: false });
        } else {
          say(
            isHindi(lang)
              ? "Namaste. Main Viva hoon. Aap ko zubaani imtihaan loonga. Kis vishay par? Do shabdon mein bataiye."
              : "This is Viva. I'll examine you out loud on whatever you name. What subject?",
          );
          armSilence();
        }
        break;
      }

      case "prompt": {
        if (!msg.last) return;                  // partial transcript: wait
        const utterance = String(msg.voicePrompt || "").trim();
        if (!utterance) return;
        clearTimeout(silenceTimer);
        await handle(utterance, msg.lang);
        break;
      }

      case "interrupt":
        aborted = true;
        speaking = false;
        break;

      case "dtmf":
        if (msg.digit === "1") {
          const lastQ = session.log[session.log.length - 1]?.q;
          say(lastQ ? `The question again. ${lastQ}` : "I haven't asked one yet.");
          armSilence();
        } else if (msg.digit === "2") {
          say("Skipping that one.");
          armSilence();
        } else if (msg.digit === "0") {
          say("Alright, we'll stop there.");
          await finish("caller-ended");
        }
        break;

      case "error":
        await saveReport(env, session);
        break;

      default:
        break;
    }
  });

  ws.addEventListener("close", () => {
    closed = true;
    clearTimeout(silenceTimer);
    ctx.waitUntil(saveReport(env, session));
  });

  ws.addEventListener("error", () => {
    closed = true;
    clearTimeout(silenceTimer);
  });

  // If Twilio never sends a setup frame, start anyway after a beat.
  setTimeout(() => {
    if (!booted) {
      booted = true;
      say("This is Viva. What subject should I examine you on?");
      armSilence();
    }
  }, 4000);
}

async function saveReport(env, session) {
  if (!env.VIVA_KV) return;
  const body = {
    topic: session.topic,
    lang: session.lang,
    tally: session.tally,
    score: score(session),
    log: session.log,
    callSid: session.callSid,
    startedAt: session.startedAt,
    endedAt: Date.now(),
  };
  const key = session.callSid || session.id;
  try {
    await env.VIVA_KV.put(`report:${key}`, JSON.stringify(body), { expirationTtl: 60 * 60 * 24 * 14 });
  } catch { /* KV optional */ }
}

/* ------------------------------------------------------------------ *
 * Pages
 * ------------------------------------------------------------------ */

const LANDING = (env, tokenError) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Viva — an oral exam you can phone</title>
<style>
:root{--ink:#0e1116;--paper:#f6f5f1;--line:#d9d6cd;--accent:#1f6f4a;--muted:#6b6a63}
*{box-sizing:border-box}body{margin:0;font-family:ui-serif,Georgia,serif;background:var(--paper);color:var(--ink)}
main{max-width:720px;margin:0 auto;padding:48px 24px}
h1{font-size:34px;margin:0 0 8px;letter-spacing:-.5px}p.lede{color:var(--muted);font-size:18px;margin:0 0 28px}
.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:20px;margin-bottom:18px}
label{font-family:ui-sans-serif,system-ui,sans-serif;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
input{width:100%;margin-top:8px;padding:12px;border:1px solid var(--line);border-radius:10px;font:inherit}
button{margin-top:14px;font:inherit;padding:12px 18px;border-radius:10px;border:1px solid var(--ink);background:var(--ink);color:#fff;cursor:pointer}
button:disabled{opacity:.4;cursor:not-allowed}button.ghost{background:#fff;color:var(--ink)}
#state{font-family:ui-sans-serif,system-ui,sans-serif;font-size:14px;color:var(--muted);margin-top:12px;min-height:20px}
ol{padding-left:20px}li{margin:6px 0;color:var(--muted)}
code{background:#f0eee8;padding:1px 5px;border-radius:4px;font-size:13px}
.err{color:#a02a1a;font-family:ui-sans-serif,system-ui,sans-serif;font-size:14px}
</style></head><body><main>
<h1>Viva</h1>
<p class="lede">An oral exam you can phone. Name a subject, answer out loud, get marked on what you actually understood.</p>
<div class="card">
  <label for="topic">What should I examine you on?</label>
  <input id="topic" placeholder="photosynthesis · class 12 physics: current electricity · the French Revolution">
  <button id="call">Call Viva in the browser</button>
  ${env.VIVA_NUMBER ? `<button class="ghost" id="dial">Or dial ${esc(env.VIVA_NUMBER)}</button>` : ""}
  <div id="state"></div>
  ${tokenError ? `<p class="err">Browser calling is not configured on this deployment (${esc(tokenError)}). ${env.VIVA_NUMBER ? `Dial ${esc(env.VIVA_NUMBER)} instead.` : ""}</p>` : ""}
</div>
<div class="card">
  <label>How it works</label>
  <ol>
    <li>The call is answered by Twilio Conversation Relay: it listens, speaks, and handles you talking over it.</li>
    <li>Your words reach this Worker over a WebSocket; the examiner model decides what to ask next and how to mark you.</li>
    <li>One question at a time. Wrong answer, it goes back a step. Right answer, it goes harder.</li>
    <li>Press <code>1</code> to hear the question again, <code>2</code> to skip, <code>0</code> to stop and get your score.</li>
  </ol>
</div>
<p class="err" id="err"></p>
</main>
<script src="https://sdk.twilio.com/js/voice/releases/2.15/twilio.min.js"></script>
<script>
const state = document.getElementById('state');
const err = document.getElementById('err');
let device = null, call = null;

async function token(topic) {
  const r = await fetch('/token?topic=' + encodeURIComponent(topic));
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'token failed');
  return (await r.json()).token;
}

document.getElementById('call').onclick = async () => {
  const topic = document.getElementById('topic').value.trim();
  if (topic.length < 3) { state.textContent = 'Name a subject first.'; return; }
  try {
    state.textContent = 'Connecting…';
    if (!device) {
      device = new Twilio.Device(await token(topic), { codecPreferences: ['opus', 'pcmu'] });
      device.on('error', (e) => { err.textContent = e.message || String(e); });
    } else {
      device.updateToken(await token(topic));
    }
    call = await device.connect({ params: { topic } });
    state.textContent = 'On the call. Answer out loud.';
    call.on('disconnect', () => { state.textContent = 'Call ended.'; });
  } catch (e) {
    state.textContent = '';
    err.textContent = e.message || String(e);
  }
};
const dial = document.getElementById('dial');
if (dial) dial.onclick = () => { window.location.href = 'tel:${env.VIVA_NUMBER || ""}'; };
</script></body></html>`;

function reportPage(report) {
  if (!report) {
    return html(`<!doctype html><meta charset="utf-8"><title>Viva report</title>
<body style="font-family:ui-serif,Georgia,serif;max-width:720px;margin:48px auto;padding:0 24px">
<h1>No report for that call</h1><p>Reports are kept for fourteen days.</p><p><a href="/">Back</a></p></body>`);
  }
  const s = report.score;
  const rows = report.log
    .filter((e) => e.q)
    .map((e) => `<tr><td>${esc(e.q)}</td><td>${esc(e.a || "—")}</td><td class="v ${esc(e.verdict || "")}">${esc(e.verdict || "—")}</td></tr>`)
    .join("");
  return html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Viva report — ${esc(report.topic)}</title>
<style>
body{font-family:ui-serif,Georgia,serif;max-width:820px;margin:40px auto;padding:0 24px;background:#f6f5f1;color:#0e1116}
h1{font-size:28px;margin:0 0 4px}.muted{color:#6b6a63}
.score{font-size:44px;font-weight:600;margin:12px 0 0}
table{width:100%;border-collapse:collapse;margin-top:24px;background:#fff;border:1px solid #d9d6cd;border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:12px;border-bottom:1px solid #eee;vertical-align:top;font-size:15px}
th{font-family:ui-sans-serif,system-ui,sans-serif;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b6a63}
td.v{font-family:ui-sans-serif,system-ui,sans-serif;font-size:13px}
td.v.correct{color:#1f6f4a}td.v.partial{color:#9a4b12}td.v.wrong{color:#a02a1a}
</style>
<h1>${esc(report.topic || "Viva")}</h1>
<p class="muted">${new Date(report.startedAt).toLocaleString("en-IN")}${report.callSid ? ` · call ${esc(report.callSid)}` : ""}</p>
${s ? `<div class="score">${s.ten}/10</div>
<p class="muted">${s.correct} correct · ${s.partial} partial · ${s.wrong} wrong · ${s.unknown} not attempted</p>` : ""}
<table><thead><tr><th>Question</th><th>They said</th><th>Mark</th></tr></thead><tbody>${rows || `<tr><td colspan="3" class="muted">No questions were asked.</td></tr>`}</tbody></table>
<p style="margin-top:24px"><a href="/">Examine me again</a></p>`);
}

/* ------------------------------------------------------------------ *
 * Router
 * ------------------------------------------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/" || path === "") {
      let tokenError = null;
      if (!env.TWILIO_API_KEY_SID || !env.TWIML_APP_SID) tokenError = "missing Twilio API key or TwiML app";
      return html(LANDING(env, tokenError));
    }

    if (path === "/health") {
      let probe = null;
      if (url.searchParams.get("probe") === "1" && env.AI) {
        try {
          const out = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
            messages: [{ role: "user", content: "Reply with the single word: ready" }],
            max_tokens: 8,
          });
          probe = { ok: true, sample: readModelText(out).slice(0, 60), keys: out && typeof out === "object" ? Object.keys(out).slice(0, 6) : typeof out };
        } catch (e) {
          probe = { ok: false, error: String(e.message || e).slice(0, 300) };
        }
      }
      return json({
        probe,
        ok: true,
        version: VERSION,
        llm: env.SARVAM_API_KEY ? "sarvam" : env.LLM_BASE_URL ? "openai-compatible" : env.AI ? "workers-ai" : "none",
        twilio: Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN),
        browserCalling: Boolean(env.TWILIO_API_KEY_SID && env.TWIML_APP_SID),
        number: env.VIVA_NUMBER || null,
        kv: Boolean(env.VIVA_KV),
      });
    }

    if (path === "/token") {
      try {
        const token = await accessToken(env, `judge-${crypto.randomUUID().slice(0, 8)}`);
        return json({ token, identity: "browser", topic: url.searchParams.get("topic") || "" });
      } catch (e) {
        return json({ error: String(e.message || e) }, 501);
      }
    }

    if (path === "/voice") {
      const params = Object.fromEntries(url.searchParams);
      const sigOk = await validTwilioSignature({
        url: request.url,
        params: request.method === "POST" ? Object.fromEntries(await request.formData()) : params,
        signature: request.headers.get("x-twilio-signature"),
        authToken: env.TWILIO_AUTH_TOKEN,
      });
      if (!sigOk) return new Response("bad signature", { status: 403 });

      const host = url.host;
      const topic = clip(params.topic || "", 120);
      const lang = params.lang || "en-IN";
      const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect action="https://${host}/voice/after">
    <ConversationRelay
      url="wss://${host}/ws"
      language="${esc(lang)}"
      transcriptionLanguage="multi"
      ttsProvider="ElevenLabs"
      interruptible="speech"
      dtmfDetection="true"
      hints="${esc(topic ? `oral exam, viva, ${topic}` : "oral exam, viva, revision")}"
      welcomeGreeting="${esc(topic ? `Viva on ${topic}.` : "This is Viva.")}"
      welcomeGreetingInterruptible="speech">
      <Parameter name="topic" value="${esc(topic)}" />
      <Parameter name="lang" value="${esc(lang)}" />
    </ConversationRelay>
  </Connect>
</Response>`;
      return new Response(twiml, { headers: { "content-type": "text/xml; charset=utf-8" } });
    }

    if (path === "/voice/after") {
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response><Say>Goodbye.</Say></Response>`, {
        headers: { "content-type": "text/xml; charset=utf-8" },
      });
    }

    if (path === "/ws") {
      if (request.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });

      // Conversation Relay signs the handshake URL with the account auth token.
      const sigOk = await validTwilioSignature({
        url: request.url,
        params: {},
        signature: request.headers.get("x-twilio-signature"),
        authToken: env.TWILIO_AUTH_TOKEN,
      });
      if (!sigOk) return new Response("bad signature", { status: 403 });

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      relaySession(server, env, ctx);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === "/api/turn") {
      // Text-mode harness: same examiner, no phone. Used by tests and by the
      // browser fallback when the mic is unavailable.
      if (request.method !== "POST") return json({ error: "POST a JSON body" }, 405);
      const body = await request.json().catch(() => ({}));
      const session = newSession(body.topic || "", body.lang || "en-IN");
      if (body.session) Object.assign(session, body.session);
      const res = await examinerTurn({ session, utterance: body.utterance || "", lang: body.lang, env });
      return json({ ok: res.ok, error: res.error || null, reply: res.reply, turn: res.turn, session: res.session, score: score(res.session) });
    }

    if (path === "/call") {
      // Outbound trigger: POST {to, topic}. Judges can use this instead of dialling.
      if (request.method !== "POST") return json({ error: "POST {to, topic}" }, 405);
      const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN } = env;
      if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !env.VIVA_NUMBER) {
        return json({ error: "outbound calling not configured" }, 501);
      }
      const body = await request.json().catch(() => ({}));
      const to = String(body.to || "").trim();
      if (!/^\+[1-9]\d{6,15}$/.test(to)) return json({ error: "to must be E.164, e.g. +919876543210" }, 400);
      const topic = clip(String(body.topic || ""), 120);

      const form = new URLSearchParams({
        To: to,
        From: env.VIVA_NUMBER,
        Url: `https://${url.host}/voice?topic=${encodeURIComponent(topic)}`,
        Method: "POST",
      });
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Calls.json`, {
        method: "POST",
        headers: {
          authorization: "Basic " + btoa(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form,
      });
      const d = await r.json().catch(() => ({}));
      return json({ ok: r.ok, sid: d.sid, status: d.status, error: d.message }, r.ok ? 200 : 502);
    }

    const m = path.match(/^\/report\/(.+)$/);
    if (m) {
      if (!env.VIVA_KV) return reportPage(null);
      const raw = await env.VIVA_KV.get(`report:${m[1]}`);
      return reportPage(raw ? JSON.parse(raw) : null);
    }

    return json({ error: "not found", paths: ["/", "/health", "/token", "/voice", "/ws", "/call", "/report/:callSid", "/api/turn"] }, 404);
  },
};
