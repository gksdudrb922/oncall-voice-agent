import Fastify from "fastify";
import fastifyFormBody from "@fastify/formbody";
import fastifyWs from "@fastify/websocket";
import twilio from "twilio";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { CallSession, openingLine, speakable } from "./agent.js";
import { createWorld, snapshot, callSummary, handoffBriefing } from "./world.js";
import { startOps, ops } from "./ops.js";
import { STT_PROFILES, DEFAULT_STT, TEST_SENTENCES, DICTATION_GREETING, DictationSession, saveResult, loadResults } from "./stt.js";

const PORT = Number(process.env.PORT || 8080);
const DOMAIN = process.env.PUBLIC_DOMAIN;
const AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const SIGNATURE_MODE = process.env.SIGNATURE_MODE || "enforce"; // "enforce" | "warn"
const TTS_VOICE = process.env.TTS_VOICE || "";
const ACCESS_CODE = process.env.DEMO_ACCESS_CODE || "";
const MAX_CONCURRENT_CALLS = Number(process.env.MAX_CONCURRENT_CALLS || 2);
const MAX_CALLS_PER_DAY = Number(process.env.MAX_CALLS_PER_DAY || 60);
const root = fileURLToPath(new URL("..", import.meta.url));
// Outbound calls go only to these numbers. There is no way to dial an arbitrary number from the page.
const ONCALL_NUMBERS = (process.env.ONCALL_NUMBERS || "").split(",").map((n) => n.trim()).filter((n) => /^\+[1-9]\d{7,14}$/.test(n));
const MAX_PAGES_PER_DAY = Number(process.env.MAX_PAGES_PER_DAY || 20);
const PAGE_COOLDOWN_SECONDS = Number(process.env.PAGE_COOLDOWN_SECONDS || 60);
const MAX_CALL_SECONDS = Number(process.env.MAX_CALL_SECONDS || 600);
const MAX_MINUTES_PER_DAY = Number(process.env.MAX_MINUTES_PER_DAY || 60);
const MAX_CALLS_PER_CALLER = Number(process.env.MAX_CALLS_PER_CALLER || 6);
// The secondary on-call is a browser: a tab that chose "stand by" on the page registers under this identity.
const SECONDARY = "secondary-oncall";
const rooms = new Map(); // conference room -> { entry, session, briefing, joined }
// Twilio's semantic turn detection waits a little longer before deciding the caller has finished, so a
// sentence with a pause in it arrives as one turn instead of several. Off by default until measured on calls.
const TURN_DETECTION = process.env.TURN_DETECTION === "on";
const TURN_SETTINGS = { turnDetection: true, turnMinSilence: Number(process.env.TURN_MIN_SILENCE_MS || 500), speechTimeout: 2000 };
const SMS_SUMMARY = (process.env.SMS_SUMMARY || "on") !== "off";
const mask = (n) => n.slice(0, 3) + "•".repeat(Math.max(0, n.length - 5)) + n.slice(-2);
const rest = twilio(process.env.TWILIO_API_KEY, process.env.TWILIO_API_SECRET, { accountSid: process.env.TWILIO_ACCOUNT_SID });

if (!DOMAIN) {
  console.error("PUBLIC_DOMAIN is not set (the public hostname Twilio reaches this server on, without a scheme).");
  process.exit(1);
}

const HINTS = "give me the briefing, what do the logs say, check the logs, roll it back, did it work, acknowledge, escalate, checkout API, payments gateway, rollback, replicas, incident, error rate, deploy";

// Prefix every log line with wall-clock time so gaps in a call can be read off the log.
for (const level of ["log", "warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => original(new Date().toISOString().slice(11, 23), ...args);
}

// Last line of defence: log and keep serving the other calls.
process.on("uncaughtException", (err) => console.error("[fatal] uncaught exception:", err));
process.on("unhandledRejection", (err) => console.error("[fatal] unhandled rejection:", err));

const fastify = Fastify({ logger: false });
await fastify.register(fastifyFormBody);
await fastify.register(fastifyWs);

// Twilio signs every request with the account auth token; reject anything else.
function signatureOk(req, url, params) {
  const signature = req.headers["x-twilio-signature"];
  const ok = Boolean(signature) && twilio.validateRequest(AUTH_TOKEN, signature, url, params);
  if (!ok) console.warn(`[signature] invalid or missing for ${url} (mode=${SIGNATURE_MODE})`);
  return ok || SIGNATURE_MODE !== "enforce";
}

// ---- Spend guards: this line is public, so cap what a stranger can burn. ----
const active = new Set();
let day = "";
let callsToday = 0;
let secondsToday = 0;
let pausedDay = ""; // set when a Twilio usage alert fires: no more calls that day
const perCaller = new Map(); // caller -> calls today
function rollDay() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) {
    day = today;
    callsToday = 0;
    secondsToday = 0;
    perCaller.clear();
  }
  return today;
}
function admitCall(caller) {
  const today = rollDay();
  if (pausedDay === today) return "daily_limit";
  if (active.size >= MAX_CONCURRENT_CALLS) return "busy";
  if (callsToday >= MAX_CALLS_PER_DAY) return "daily_limit";
  if (secondsToday >= MAX_MINUTES_PER_DAY * 60) return "daily_limit";
  // The allow-listed engineer is exempt from the per-caller cap; everyone else gets a few calls a day.
  if (caller && !ONCALL_NUMBERS.includes(caller) && (perCaller.get(caller) || 0) >= MAX_CALLS_PER_CALLER) return "caller_limit";
  if (caller) perCaller.set(caller, (perCaller.get(caller) || 0) + 1);
  callsToday++;
  return null;
}
function recordCallSeconds(startedAt) {
  rollDay();
  secondsToday += Math.ceil((Date.now() - startedAt) / 1000);
}

function codeOk(code) {
  if (!ACCESS_CODE) return true;
  const a = Buffer.from(String(code || ""));
  const b = Buffer.from(ACCESS_CODE);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---- Live view: each browser tab watches one channel over server-sent events. ----
const PHONE_CHANNEL = "phone"; // calls that arrive over the phone number
const watchers = new Map(); // channel -> Set<reply.raw>
const replay = new Map(); // channel -> { events, state }: the current call, for tabs that open mid-call
function publish(channel, event) {
  if (event.type === "staged" || (event.type === "call_started" && !replay.has(channel))) replay.set(channel, { events: [], state: null });
  const kept = replay.get(channel);
  if (kept) {
    if (event.type === "state") kept.state = event;
    else if (kept.events.length < 5000) kept.events.push(event);
  }
  const subs = watchers.get(channel);
  if (!subs) return;
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of subs) res.write(line);
}

// ---- Environments: every call works in its own leased environment of the target system (see target/). ----
const staged = new Map(); // CallSid or viewId -> entry
const SCENARIOS = ["leak", "gateway"];
// Which incident calls to the phone number get. Empty means one at random. Set from the page; reverts after a while.
let phoneScenario = "";
let phoneScenarioTimer = null;
fastify.post("/api/scenario", async (req, reply) => {
  if (!ACCESS_CODE || !codeOk(req.body?.code)) return reply.code(401).send({ error: "Wrong access code." });
  phoneScenario = SCENARIOS.includes(req.body?.scenario) ? req.body.scenario : "";
  clearTimeout(phoneScenarioTimer);
  phoneScenarioTimer = setTimeout(() => (phoneScenario = ""), 30 * 60_000);
  console.log(`[env] phone calls now get scenario: ${phoneScenario || "random"}`);
  return { scenario: phoneScenario };
});
async function stage(key, channel, scenario) {
  const holder = `call-${key.slice(-10)}`;
  const lease = await ops.lease(holder, { minutes: Math.ceil(MAX_CALL_SECONDS / 60) + 3, scenario: SCENARIOS.includes(scenario) ? scenario : undefined });
  if (lease.error) return lease;
  const entry = { keys: [key], env: lease.env, holder, world: createWorld(lease.env, lease), channel, session: null, state: null, gone: false };
  entry.state = await snapshot(entry.world);
  entry.ticker = setInterval(async () => {
    const state = await snapshot(entry.world);
    if (entry.gone) return;
    entry.state = state;
    publish(entry.channel, { type: "state", state });
    if (state.incident.open_incident) entry.session?.announceAlert(state.incident);
  }, 1000);
  // Safety net for a call that never connects (hung up while ringing, or the alert never fired).
  // The environment also expires the lease on its side.
  entry.expiry = setTimeout(() => unstage(entry), 120_000);
  staged.set(key, entry);
  console.log(`[env] ${lease.env} leased for ${holder}; faulty release rolling out`);
  return entry;
}
function unstage(entry) {
  if (!entry || entry.gone) return;
  entry.gone = true;
  clearInterval(entry.ticker);
  clearTimeout(entry.expiry);
  for (const key of entry.keys) staged.delete(key);
  ops.release(entry.env, entry.holder).then(() => console.log(`[env] ${entry.env} released by ${entry.holder}`));
}

// Liveness for the platform, plus whether the target environment answers, for the outside uptime check.
fastify.get("/health", async () => {
  const target = await ops.health();
  return { ok: true, target: target.ok === true, calls: active.size };
});

fastify.get("/", async (_req, reply) => {
  reply.type("text/html").send(await readFile(`${root}public/index.html`));
});

fastify.get("/stt", async (_req, reply) => {
  reply.type("text/html").send(await readFile(`${root}public/stt.html`));
});

fastify.post("/api/stt", async (req, reply) => {
  if (!codeOk(req.body?.code)) return reply.code(401).send({ error: "Wrong access code." });
  return { profiles: Object.keys(STT_PROFILES), current: DEFAULT_STT, sentences: TEST_SENTENCES, results: await loadResults() };
});

fastify.get("/vendor/twilio.min.js", async (_req, reply) => {
  reply
    .type("application/javascript")
    .header("cache-control", "public, max-age=86400")
    .send(await readFile(`${root}node_modules/@twilio/voice-sdk/dist/twilio.min.js`));
});

// Short-lived token that lets one browser tab call this app, and nothing else.
fastify.post("/api/token", async (req, reply) => {
  if (!codeOk(req.body?.code)) return reply.code(401).send({ error: "Wrong access code." });
  const viewId = randomBytes(12).toString("hex");
  // A tab standing by as the secondary on-call may receive calls; every other tab can only place one.
  const standby = req.body?.role === "secondary";
  const token = new twilio.jwt.AccessToken(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_API_KEY, process.env.TWILIO_API_SECRET, {
    identity: standby ? SECONDARY : `web-${viewId.slice(0, 8)}`,
    ttl: standby ? 3600 : 900,
  });
  token.addGrant(new twilio.jwt.AccessToken.VoiceGrant(standby ? { incomingAllow: true } : { outgoingApplicationSid: process.env.TWIML_APP_SID, incomingAllow: false }));
  return { token: token.toJwt(), viewId, phoneNumber: process.env.TWILIO_PHONE_NUMBER };
});

// "Page the on-call engineer": the agent places the call. Guarded because outbound calls are what toll-fraud abuses.
let pagesDay = "";
let pagesToday = 0;
const lastPaged = new Map(); // number -> ms
fastify.post("/api/page", async (req, reply) => {
  if (!ACCESS_CODE || !codeOk(req.body?.code)) return reply.code(401).send({ error: "Wrong access code." });
  const to = ONCALL_NUMBERS[Number(req.body?.index) || 0];
  if (!to) return reply.code(503).send({ error: "No on-call number is configured on the server." });
  const today = new Date().toISOString().slice(0, 10);
  if (today !== pagesDay) {
    pagesDay = today;
    pagesToday = 0;
  }
  const wait = PAGE_COOLDOWN_SECONDS - Math.floor((Date.now() - (lastPaged.get(to) || 0)) / 1000);
  if (wait > 0) return reply.code(429).send({ error: `That number was just called. Try again in ${wait} seconds.` });
  if (pagesToday >= MAX_PAGES_PER_DAY) return reply.code(429).send({ error: "The outbound call limit for today is used up." });
  if (active.size >= MAX_CONCURRENT_CALLS) return reply.code(429).send({ error: "All lines are in use. Try again in a few minutes." });
  if (pausedDay === today || secondsToday >= MAX_MINUTES_PER_DAY * 60) return reply.code(429).send({ error: "The line has reached its limit for today." });
  pagesToday++;
  lastPaged.set(to, Date.now());
  const viewId = randomBytes(12).toString("hex");
  const entry = await stage(viewId, viewId, req.body?.scenario);
  if (entry.error) {
    lastPaged.delete(to);
    return reply.code(entry.unreachable ? 502 : 429).send({ error: entry.unreachable ? "The demo environment is not reachable right now." : "All demo environments are in use. Try again in a few minutes." });
  }
  const twimlUrl = entry.twimlUrl = `https://${DOMAIN}/twiml?viewId=${viewId}${STT_PROFILES[req.body?.stt] ? `&stt=${req.body.stt}` : ""}${req.body?.mode === "dictation" ? "&mode=dictation" : ""}`;
  pageWhenAlertFires(entry, to, viewId, twimlUrl).catch((err) => console.error("[page] failed:", err));
  return { viewId, to: mask(to) };
});

// The faulty release is rolling out. Nothing is dialled until the alert rule really fires.
async function pageWhenAlertFires(entry, to, viewId, twimlUrl) {
  publish(viewId, { type: "staged", text: "Faulty release deployed to checkout-api. Waiting for the alert rule to fire.", state: entry.state });
  const deadline = Date.now() + 60_000;
  while (!entry.gone && !entry.state.incident.open_incident && Date.now() < deadline) await sleep(250);
  if (entry.gone) return;
  if (!entry.state.incident.open_incident) {
    publish(viewId, { type: "call_status", status: "failed", detail: "The alert did not fire within a minute, so nobody was paged." });
    lastPaged.delete(to);
    return unstage(entry);
  }
  const { incident } = entry.state;
  console.log(`[page] ${incident.incident_id} fired at ${incident.current_error_rate_percent}% errors; calling ${mask(to)}`);
  publish(viewId, { type: "alert", incident, to: mask(to) });
  try {
    const call = await rest.calls.create({
      to,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: twimlUrl,
      method: "POST",
      timeout: 30, // seconds of ringing before giving up
      timeLimit: MAX_CALL_SECONDS + 30, // hard stop on Twilio's side even if this server dies
      statusCallback: `https://${DOMAIN}/call-status?viewId=${viewId}`,
      statusCallbackEvent: ["ringing", "answered", "completed"],
      statusCallbackMethod: "POST",
    });
    console.log(`[page] calling ${mask(to)} as ${call.sid}`);
  } catch (err) {
    console.error(`[page] could not call ${mask(to)}: ${err.message}`);
    lastPaged.delete(to);
    publish(viewId, { type: "call_status", status: "failed", detail: `Twilio refused the call: ${err.message}` });
    unstage(entry);
  }
}

// Twilio usage trigger: account spend crossed a threshold. Pause the line for the day and tell the owner.
fastify.post("/usage-alert", async (req, reply) => {
  if (!signatureOk(req, `https://${DOMAIN}${req.url}`, req.body || {})) return reply.code(403).send("Forbidden");
  const { CurrentValue, TriggerValue, Recurring, UsageCategory } = req.body || {};
  pausedDay = new Date().toISOString().slice(0, 10);
  console.warn(`[usage] ${UsageCategory} ${Recurring || "total"} reached ${CurrentValue} (threshold ${TriggerValue}); line paused for today`);
  const owner = ONCALL_NUMBERS[0];
  if (owner) {
    const body = `Twilio spend alert: $${CurrentValue} ${Recurring || "total"} (limit $${TriggerValue}). On-call agent line paused until 00:00 UTC.`.slice(0, 140);
    rest.messages.create({ to: owner, from: process.env.TWILIO_PHONE_NUMBER, body }).catch((err) => console.error(`[usage] could not text the owner: ${err.message}`));
  }
  reply.code(204).send();
});

// Progress of an outbound call, relayed to the tab that triggered it.
fastify.post("/call-status", async (req, reply) => {
  if (!signatureOk(req, `https://${DOMAIN}${req.url}`, req.body || {})) return reply.code(403).send("Forbidden");
  const { CallSid, CallStatus, CallDuration } = req.body || {};
  console.log(`[page] ${CallSid} ${CallStatus}${CallDuration ? ` ${CallDuration}s` : ""}`);
  if (/^[a-f0-9]{24}$/.test(req.query.viewId || "")) publish(req.query.viewId, { type: "call_status", status: CallStatus });
  const unanswered = ["no-answer", "busy", "failed", "canceled"].includes(CallStatus);
  // A person who was being brought into a live call did not pick up: tell the caller.
  const room = rooms.get(req.query.room);
  if (room && unanswered && !room.joined) {
    rooms.delete(req.query.room);
    room.entry.room = null;
    publish(room.entry.channel, { type: "note", text: "secondary on-call did not answer" });
    room.session.report("The secondary on-call did not pick up the phone, so nobody has joined. Tell the caller in one sentence and carry on.");
  }
  const entry = staged.get(req.query.viewId);
  if (entry && !entry.session && unanswered && !entry.escalated && entry.twimlUrl) {
    // The primary on-call did not answer the page: ring the secondary.
    entry.escalated = true;
    console.log(`[page] primary did not answer (${CallStatus}); calling the secondary on-call`);
    publish(entry.channel, { type: "escalated", text: `Primary on-call did not answer (${CallStatus}). Calling the secondary on-call.` });
    rest.calls
      .create({
        to: `client:${SECONDARY}`,
        from: process.env.TWILIO_PHONE_NUMBER,
        url: `${entry.twimlUrl}&escalated=1`,
        method: "POST",
        timeout: 30,
        timeLimit: MAX_CALL_SECONDS + 30,
        statusCallback: `https://${DOMAIN}/call-status?viewId=${req.query.viewId}`,
        statusCallbackEvent: ["ringing", "answered", "completed"],
        statusCallbackMethod: "POST",
      })
      .catch((err) => {
        console.error(`[page] could not call the secondary: ${err.message}`);
        unstage(entry);
      });
  } else if (entry && !entry.session && (unanswered || CallStatus === "completed")) {
    // Nobody picked up, or the call ended before the voice session began: give the environment back.
    unstage(entry);
  }
  reply.code(204).send();
});

fastify.get("/api/events", (req, reply) => {
  const { view, code } = req.query;
  const channel = view === PHONE_CHANNEL ? PHONE_CHANNEL : /^[a-f0-9]{24}$/.test(view || "") ? view : null;
  if (!channel || !codeOk(code)) return reply.code(401).send({ error: "Not allowed." });
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(": connected\n\n");
  const kept = replay.get(channel);
  if (kept) for (const e of kept.state ? [...kept.events, kept.state] : kept.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  if (!watchers.has(channel)) watchers.set(channel, new Set());
  watchers.get(channel).add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 20000);
  req.raw.on("close", () => {
    clearInterval(ping);
    watchers.get(channel)?.delete(res);
    if (watchers.get(channel)?.size === 0) watchers.delete(channel);
  });
});

// Voice webhook: hand the call to Conversation Relay.
fastify.post("/twiml", async (req, reply) => {
  // Twilio signs the full URL, including the query string an outbound call carries.
  if (!signatureOk(req, `https://${DOMAIN}${req.url}`, req.body || {})) {
    return reply.code(403).send("Forbidden");
  }
  const response = new twilio.twiml.VoiceResponse();
  // The secondary on-call picking up a call that brings them into a live incident call.
  const joining = rooms.get(req.query?.room);
  if (req.query?.mode === "join") {
    if (!joining) {
      response.hangup();
      return reply.type("text/xml").send(response.toString());
    }
    joining.joined = true;
    const relay = response.connect({ action: `https://${DOMAIN}/connect-action` }).conversationRelay({ url: `wss://${DOMAIN}/ws`, welcomeGreeting: joining.briefing, language: "en-US" });
    relay.parameter({ name: "mode", value: "join" });
    relay.parameter({ name: "room", value: req.query.room });
    console.log(`[join] ${req.body?.CallSid} secondary on-call answered; briefing, then ${req.query.room}`);
    return reply.type("text/xml").send(response.toString());
  }
  const refused = admitCall(req.body?.Direction === "outbound-api" ? req.body?.To : req.body?.From);
  if (refused) {
    console.log(`[call] ${req.body?.CallSid} refused: ${refused}`);
    response.say(
      refused === "busy"
        ? "All demo lines are in use right now. Please try again in a few minutes."
        : refused === "caller_limit"
          ? "You have reached today's limit of calls to this demo line. Please try again tomorrow."
          : "This demo line has reached its limit for today. Please try again tomorrow.",
    );
    response.hangup();
    return reply.type("text/xml").send(response.toString());
  }
  const outbound = req.body?.Direction === "outbound-api";
  const opt = (name) => req.query?.[name] || req.body?.[name] || "";
  const stt = STT_PROFILES[opt("stt")] ? opt("stt") : DEFAULT_STT;
  const dictation = opt("mode") === "dictation";
  const wanted = opt("viewId");
  const viewId = /^[a-f0-9]{24}$/.test(wanted) ? wanted : PHONE_CHANNEL;
  const callSid = String(req.body?.CallSid || "");
  let opening = DICTATION_GREETING;
  if (!dictation) {
    // An outbound page already holds an environment whose alert fired. Anyone calling in gets one now:
    // the faulty release starts rolling out as the call connects.
    let entry = staged.get(viewId);
    if (!entry) {
      entry = await stage(callSid, viewId, opt("scenario") || (viewId === PHONE_CHANNEL ? phoneScenario : ""));
      if (!entry.error) publish(viewId, { type: "staged", text: "Call connected. Faulty release deployed to checkout-api; the agent will announce the alert when it fires.", state: entry.state });
    }
    if (entry.error) {
      console.log(`[call] ${callSid} refused: ${entry.error}`);
      response.say(entry.unreachable ? "The demo environment is not reachable right now. Please try again in a minute." : "All demo lines are in use right now. Please try again in a few minutes.");
      response.hangup();
      return reply.type("text/xml").send(response.toString());
    }
    if (!entry.keys.includes(callSid)) entry.keys.push(callSid);
    staged.set(callSid, entry);
    entry.openedWithIncident = Boolean(entry.state.incident.open_incident);
    opening = entry.opening = openingLine(entry.state.incident, { outbound, escalated: opt("escalated") === "1" });
  }
  const connect = response.connect({ action: `https://${DOMAIN}/connect-action` });
  const relay = {
    url: `wss://${DOMAIN}/ws`,
    welcomeGreeting: opening,
    ...STT_PROFILES[stt],
    language: "en-US",
    hints: HINTS,
    ignoreBackchannel: true,
    interruptSensitivity: "medium",
    dtmfDetection: true, // keypad fallback for the confirmation: 1 is yes, 2 is no
    ...(TURN_DETECTION || opt("turn") === "1" ? TURN_SETTINGS : {}),
    // echoPromptFiltering stays off: it drops caller words that match what the agent just said,
    // which swallowed the caller's "Yes" right after "Say yes to run it".
  };
  if (TTS_VOICE) {
    relay.ttsProvider = "ElevenLabs";
    relay.voice = TTS_VOICE;
  }
  const relayNoun = connect.conversationRelay(relay);
  // Browser calls carry the id of the tab that placed them, so that tab can watch the call.
  relayNoun.parameter({ name: "stt", value: stt });
  if (dictation) relayNoun.parameter({ name: "mode", value: "dictation" });
  relayNoun.parameter({ name: "viewId", value: viewId });
  console.log(`[call] ${req.body?.CallSid} ${outbound ? `to ${mask(req.body?.To || "")}` : `from ${req.body?.From}`} -> Conversation Relay (stt=${stt}${dictation ? ", speech test" : ""})`);
  reply.type("text/xml").send(response.toString());
});

// Runs when the Conversation Relay session ends (we sent "end", or it failed).
fastify.post("/connect-action", async (req, reply) => {
  if (!signatureOk(req, `https://${DOMAIN}/connect-action`, req.body || {})) {
    return reply.code(403).send("Forbidden");
  }
  const { CallSid, SessionStatus, SessionDuration, HandoffData, ErrorCode, ErrorMessage } = req.body || {};
  console.log(`[call] ${CallSid} relay session ${SessionStatus} after ${SessionDuration}s`, HandoffData || "", ErrorCode ? `error ${ErrorCode} ${ErrorMessage}` : "");
  const response = new twilio.twiml.VoiceResponse();
  let handoff = {};
  try {
    handoff = JSON.parse(HandoffData || "{}");
  } catch {}
  if (handoff.reason === "conference" && rooms.has(handoff.room)) {
    // Both people leave their voice sessions and meet in one conference; the agent is no longer on the line.
    response.dial({ timeLimit: 300 }).conference({ startConferenceOnEnter: true, endConferenceOnExit: true, beep: false, waitUrl: "" }, handoff.room);
  } else response.hangup();
  reply.type("text/xml").send(response.toString());
});

fastify.register(async (app) => {
  app.get("/ws", { websocket: true }, (ws, req) => {
    if (!signatureOk(req, `wss://${DOMAIN}/ws`, {})) {
      ws.close(1008, "invalid signature");
      return;
    }
    let session = null;
    let channel = PHONE_CHANNEL;
    let entry = null; // the environment this call works in
    let dictation = false;
    const connectedAt = Date.now();
    let engineer = null; // the allow-listed number on this call, if any
    let promptAt = 0; // for logging how long the caller waits for the first word
    const send = (obj) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    };

    ws.on("message", (data) => {
      try {
        onMessage(data);
      } catch (err) {
        // One call's failure must not take the server, and every other call, down with it.
        console.error(`[relay] message handling failed for ${session?.callSid ?? "?"}:`, err);
      }
    });
    const onMessage = (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      switch (msg.type) {
        case "setup":
          console.log(`[relay] setup ${msg.callSid} ${msg.direction} from ${msg.from}`);
          channel = msg.customParameters?.viewId || PHONE_CHANNEL;
          engineer = ONCALL_NUMBERS.find((n) => n === (msg.direction === "outbound-api" ? msg.to : msg.from)) || null;
          if (msg.customParameters?.mode === "join") {
            // The secondary on-call is hearing the briefing. When it ends, move both people into the conference.
            const name = msg.customParameters.room;
            const room = rooms.get(name);
            if (!room) return ws.close();
            setTimeout(() => {
              publish(room.entry.channel, { type: "note", text: "secondary on-call joined; connecting the two callers" });
              send({ type: "end", handoffData: JSON.stringify({ reason: "conference", room: name }) });
              room.session.handoff(`The secondary on-call is on the line and has the briefing. Connecting you now.${room.recap ? " I'll text you the recap." : ""}`, { room: name });
            }, 1000 + room.briefing.length * 62);
            break;
          }
          if (msg.customParameters?.mode === "dictation") {
            dictation = true;
            session = new DictationSession({
              callSid: msg.callSid,
              profile: msg.customParameters.stt,
              line: msg.direction === "outbound-api" ? "phone" : String(msg.from).startsWith("client:") ? "browser" : "phone",
              end: (reason) => send({ type: "end", handoffData: JSON.stringify({ reason }) }),
              emit: (e) => {
                logEvent(msg.callSid, e);
                publish(channel, e);
              },
            });
            active.add(session);
            break;
          }
          entry = staged.get(msg.callSid);
          if (!entry) {
            console.error(`[relay] no environment staged for ${msg.callSid}`);
            send({ type: "text", token: "Sorry, something went wrong setting up this call. Please try again.", last: true });
            setTimeout(() => send({ type: "end", handoffData: JSON.stringify({ reason: "setup_failed" }) }), 5000);
            break;
          }
          session = new CallSession({
            callSid: msg.callSid,
            from: msg.from,
            world: entry.world,
            opening: entry.opening,
            alerted: entry.openedWithIncident,
            recap: Boolean(SMS_SUMMARY && engineer),
            speak: (token, last) => {
              send({ type: "text", token, last });
              if (token && promptAt) {
                console.log(`[${msg.callSid.slice(-6)}] first token after ${Date.now() - promptAt}ms`);
                promptAt = 0;
              }
              if (token) publish(channel, { type: "token", token });
            },
            end: (reason, extra) => send({ type: "end", handoffData: JSON.stringify({ reason, ...extra }) }),
            emit: (e) => {
              logEvent(msg.callSid, e);
              publish(channel, e);
            },
            bringIn: (input) => bringInSecondary(entry, input, Boolean(SMS_SUMMARY && engineer)),
          });
          entry.session = session;
          clearTimeout(entry.expiry);
          entry.expiry = setTimeout(() => unstage(entry), (MAX_CALL_SECONDS + 120) * 1000);
          active.add(session);
          publish(channel, { type: "call_started", greeting: entry.opening, state: entry.state });
          break;
        case "prompt":
          if (msg.last === false) break; // partial transcript
          promptAt = Date.now();
          session?.onPrompt(msg.voicePrompt || "").catch((err) => console.error("[relay] prompt failed", err));
          break;
        case "dtmf":
          console.log(`[${session?.callSid?.slice(-6)}] keypad: ${msg.digit}`);
          publish(channel, { type: "note", text: `keypad ${msg.digit}` });
          session?.onDigit?.(String(msg.digit))?.catch((err) => console.error("[relay] digit failed", err));
          break;
        case "interrupt":
          session?.onInterrupt(msg.utteranceUntilInterrupt || "");
          break;
        case "error":
          console.error(`[relay] error: ${msg.description}`);
          break;
        default:
          break;
      }
    };

    ws.on("close", () => {
      console.log(`[relay] closed ${session?.callSid ?? ""}`);
      if (session) recordCallSeconds(connectedAt);
      if (session && dictation) {
        active.delete(session);
        const result = session.result();
        console.log(`[stt] ${result.profile} on ${result.line}: ${result.wordErrors}/${result.words} word errors, ${result.sentencesExact}/${result.sentences} sentences exact`);
        if (result.heard.length) saveResult(result).catch((err) => console.error("[stt] could not save", err));
        publish(channel, { type: "stt_result", result });
      } else if (session) {
        active.delete(session);
        publish(channel, { type: "call_ended", state: entry.state });
        const done = () => {
          unstage(entry);
          if (channel !== PHONE_CHANNEL) replay.delete(channel);
        };
        // Text the engineer a recap they can read later. Only to an allow-listed number, and only if they took part.
        if (SMS_SUMMARY && engineer && session.history.length > 0) {
          callSummary(session.world)
            .then((body) => rest.messages.create({ to: engineer, from: process.env.TWILIO_PHONE_NUMBER, body }))
            .then((m) => {
              console.log(`[sms] summary to ${mask(engineer)} ${m.sid}: ${m.body}`);
              publish(channel, { type: "sms", to: mask(engineer), body: m.body });
            })
            .catch((err) => console.error(`[sms] could not send summary: ${err.message}`))
            .finally(done);
        } else done();
      }
      session?.close();
    });
  });
});

// Phone the secondary on-call during a live call. When they answer they hear a briefing built from the
// live state, then both people are moved into one conference.
async function bringInSecondary(entry, { reason }, recap) {
  if (entry.room) return { error: "The secondary on-call is already being called for this incident." };
  const name = `inc-${randomBytes(8).toString("hex")}`;
  entry.room = name;
  rooms.set(name, { entry, session: entry.session, briefing: speakable(await handoffBriefing(entry.world, reason)), joined: false, recap });
  setTimeout(() => rooms.delete(name), 15 * 60_000);
  try {
    const call = await rest.calls.create({
      to: `client:${SECONDARY}`,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: `https://${DOMAIN}/twiml?mode=join&room=${name}`,
      method: "POST",
      timeout: 25,
      timeLimit: 420,
      statusCallback: `https://${DOMAIN}/call-status?room=${name}`,
      statusCallbackEvent: ["completed"],
      statusCallbackMethod: "POST",
    });
    console.log(`[join] calling the secondary on-call as ${call.sid} for ${name}`);
    publish(entry.channel, { type: "note", text: "phoning the secondary on-call" });
    return { calling: "the secondary on-call", note: "Their phone is ringing. If they answer, the phone system briefs them and connects them to the caller, and you leave the call. A server note will tell you if they do not answer." };
  } catch (err) {
    rooms.delete(name);
    entry.room = null;
    console.error(`[join] could not call the secondary: ${err.message}`);
    return { error: "The call to the secondary on-call could not be placed." };
  }
}

function logEvent(callSid, e) {
  const id = callSid?.slice(-6);
  switch (e.type) {
    case "caller":
      console.log(`[${id}] caller: ${e.text}`);
      break;
    case "agent":
      console.log(`[${id}] agent${e.interrupted ? " (cut off)" : ""}: ${e.text}`);
      break;
    case "tool":
      console.log(`[${id}] tool ${e.name} ${JSON.stringify(e.input)}`);
      break;
    case "interrupt":
      console.log(`[${id}] interrupted after: "${e.heard}"`);
      break;
    case "error":
      console.log(`[${id}] error: ${e.message}`);
      break;
    default:
      console.log(`[${id}] ${e.type}: ${e.description ?? ""}`);
  }
}

console.log(`Operations API: ${await startOps()}`);
await fastify.listen({ port: PORT, host: "0.0.0.0" });
console.log(`Listening on :${PORT}. Voice webhook: https://${DOMAIN}/twiml`);
