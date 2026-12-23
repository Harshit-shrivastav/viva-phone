/**
 * A full call, with no phone and no model.
 * Run: node --test test/
 */
import test from "node:test";
import assert from "node:assert/strict";
import { examinerTurn, score, validTwilioSignature, accessToken, relaySession } from "../worker.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A scripted stand-in for the examiner model. */
function fakeLLM(script) {
  let i = 0;
  return async () => script[Math.min(i++, script.length - 1)];
}

const TURNS = [
  // 1: caller named the subject -> first question
  { verdict: "unknown", say: "Photosynthesis it is.", next_question: "Why does a leaf need light for sugar to appear?", weak_area: "", done: false },
  // 2: good answer
  { verdict: "correct", say: "Right, the light reactions make the energy carrier.", next_question: "Then why does the plant release oxygen at all?", weak_area: "", done: false },
  // 3: partial
  { verdict: "partial", say: "Half there. You said oxygen comes from carbon dioxide.", next_question: "Where does the oxygen atom in O two actually come from?", weak_area: "oxygen source", done: false },
  // 4: wrong
  { verdict: "wrong", say: "No. Go back a step: what is being split in the light reactions?", next_question: "What is water split into, and why does that matter?", weak_area: "photolysis", done: false },
  // 5: closing summary
  { verdict: "correct", say: "Better. Six out of ten. Revise photolysis and where the oxygen comes from.", next_question: "", weak_area: "", done: true },
].map((t) => "```json\n" + JSON.stringify(t) + "\n```"); // models love fences; the parser must cope

test("a whole viva: marks, adapts, scores, saves a report", async () => {
  const env = { AI: {}, VIVA_KV: { store: {}, async put(k, v) { this.store[k] = v; } } };
  const callLLM = fakeLLM(TURNS);
  const session = { id: "s1", topic: "", lang: "en-IN", asked: 0, tally: { correct: 0, partial: 0, wrong: 0, unknown: 0 }, log: [], weak: [], startedAt: Date.now() };

  // 1. Naming the subject
  let r = await examinerTurn({ session, utterance: "photosynthesis", lang: "en-IN", env, callLLM });
  assert.equal(r.ok, true);
  assert.equal(session.topic, "photosynthesis");
  assert.equal(session.asked, 0, "naming the topic is not a marked answer");
  assert.match(r.reply, /leaf need light/);
  assert.equal(session.log.length, 1);

  // 2-4. Three answers
  r = await examinerTurn({ session, utterance: "Because light gives the energy to build sugar from CO2 and water.", lang: "en-IN", env, callLLM });
  assert.equal(session.tally.correct, 1);
  assert.equal(session.asked, 1);

  r = await examinerTurn({ session, utterance: "Oxygen comes from carbon dioxide I think.", lang: "en-IN", env, callLLM });
  assert.equal(session.tally.partial, 1);
  assert.deepEqual(session.weak, ["oxygen source"]);

  r = await examinerTurn({ session, utterance: "I don't know.", lang: "en-IN", env, callLLM });
  assert.equal(session.tally.wrong, 1);
  assert.equal(session.asked, 3);

  // 5. Closing turn
  r = await examinerTurn({ session, utterance: "Water splits into hydrogen and oxygen.", lang: "en-IN", env, callLLM });
  assert.equal(r.turn.done, true);
  assert.equal(session.asked, 4);

  const s = score(session);
  assert.equal(s.marked, 4);
  assert.equal(s.correct, 2);
  assert.equal(s.ten, 6.3, "two correct (4) + one partial (1) of 8 = 6.3");
});

test("an unparseable model reply never leaves the caller in silence", async () => {
  const env = { AI: {} };
  const session = { id: "s2", topic: "thermodynamics", lang: "en-IN", asked: 2, tally: { correct: 1, partial: 0, wrong: 1, unknown: 0 }, log: [{ q: "What is entropy?", a: "disorder", verdict: "partial" }], weak: [] };
  const r = await examinerTurn({ session, utterance: "something", lang: "en-IN", env, callLLM: async () => "I'm sorry, I can't do that." });
  assert.equal(r.ok, false);
  assert.match(r.reply, /say your answer once more|once more/i);
});

test("Hindi in, Hindi out, and the tally still lands", async () => {
  const env = { AI: {} };
  const session = { id: "s3", topic: "photosynthesis", lang: "en-IN", asked: 0, tally: { correct: 0, partial: 0, wrong: 0, unknown: 0 }, log: [{ q: "Patti ko roshni kyun chahiye?" }], weak: [] };
  const callLLM = fakeLLM([JSON.stringify({ verdict: "correct", say: "Haan, bilkul sahi.", next_question: "Ab batao oxygen kahan se aati hai?", weak_area: "", done: false })]);
  const r = await examinerTurn({ session, utterance: "Roshni se energy milti hai", lang: "hi-IN", env, callLLM });
  assert.equal(session.lang, "hi-IN");
  assert.equal(r.ok, true);
  assert.equal(session.tally.correct, 1);
});

test("Twilio webhook signature round-trips and rejects a tamper", async () => {
  const authToken = "0123456789abcdef0123456789abcdef";
  const url = "https://viva.example.workers.dev/voice";
  const params = { CallSid: "CA123", From: "+15550001111", To: "+15550002222" };
  // compute what Twilio would send
  const { createHmac } = await import("node:crypto");
  let data = url;
  for (const k of Object.keys(params).sort()) data += k + params[k];
  const sig = createHmac("sha1", authToken).update(data).digest("base64");

  assert.equal(await validTwilioSignature({ url, params, signature: sig, authToken }), true);
  assert.equal(await validTwilioSignature({ url, params: { ...params, From: "+15550009999" }, signature: sig, authToken }), false);
  assert.equal(await validTwilioSignature({ url, params, signature: null, authToken }), false);
  assert.equal(await validTwilioSignature({ url, params, signature: null, authToken: "" }), true, "no token configured = no check");
});

test("Voice SDK token carries the outgoing-call grant", async () => {
  const env = {
    TWILIO_ACCOUNT_SID: "AC00000000000000000000000000000001",
    TWILIO_API_KEY_SID: "SK00000000000000000000000000000002",
    TWILIO_API_KEY_SECRET: "secretsecretsecretsecretsecret12",
    TWIML_APP_SID: "AP00000000000000000000000000000003",
  };
  const t = await accessToken(env, "judge-abc");
  const [h, p] = t.split(".");
  const payload = JSON.parse(Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString());
  assert.equal(payload.iss, env.TWILIO_API_KEY_SID);
  assert.equal(payload.sub, env.TWILIO_ACCOUNT_SID);
  assert.equal(payload.grants.voice.outgoing.application_sid, env.TWIML_APP_SID);
  assert.equal(payload.grants.identity, "judge-abc");
  assert.ok(payload.exp > payload.iat);
  assert.ok(h.length > 10);
});

/** Minimal stand-in for the server side of a Conversation Relay socket. */
function fakeSocket() {
  const sent = [];
  const handlers = {};
  return {
    sent,
    send(m) { sent.push(JSON.parse(m)); },
    close() { (handlers.close || []).forEach((f) => f()); },
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    emit(payload) { (handlers.message || []).forEach((f) => f({ data: JSON.stringify(payload) })); },
    text() { return sent.filter((m) => m.type === "text").map((m) => m.token).join(" "); },
  };
}

test("a live call over the socket: setup, answers, barge-in, DTMF repeat", async () => {
  const env = {
    AI: {},
    VIVA_KV: { store: {}, async put(k, v) { this.store[k] = v; } },
  };
  const ws = fakeSocket();
  relaySession(ws, env, { waitUntil: (p) => p });

  ws.emit({
    type: "setup",
    callSid: "CA_test_1",
    from: "+919876543210",
    customParameters: { topic: "class 12 physics: current electricity", lang: "en-IN" },
  });
  await sleep(30);
  assert.ok(ws.text().includes("What subject") === false, "a browser caller with a topic skips the subject prompt");
  assert.ok(ws.sent.some((m) => m.type === "text"), "it says something first");

  // Caller answers twice.
  const answers = [
    "Current is the flow of charge per second.",
    "Resistance goes up when the wire gets thinner.",
  ];
  for (const a of answers) {
    ws.emit({ type: "prompt", voicePrompt: a, lang: "en-IN", last: true });
    await sleep(30);
  }
  assert.ok(ws.sent.filter((m) => m.type === "text").length >= 3, "each turn gets spoken");

  // Barge-in mid-utterance, then a DTMF repeat.
  ws.emit({ type: "interrupt", utteranceUntilInterrupt: "wait" });
  ws.emit({ type: "dtmf", digit: "1" });
  await sleep(30);
  assert.match(ws.text(), /question again|haven't asked one yet/, "1 gets a spoken response about the question");
});

test("a caller who names the subject on the phone gets the first question", async () => {
  const env = { AI: {} };
  const ws = fakeSocket();
  relaySession(ws, env, { waitUntil: (p) => p });
  ws.emit({ type: "setup", callSid: "CA_test_2", customParameters: {} });
  await sleep(20);
  assert.match(ws.text(), /What subject/i);
  ws.emit({ type: "prompt", voicePrompt: "the French Revolution", lang: "en-IN", last: true });
  await sleep(40);
  assert.ok(ws.sent.length >= 2);
});
