import Anthropic from "@anthropic-ai/sdk";
import {
  SERVICE_NAMES,
  GUARDED_ACTIONS,
  getIncidentSummary,
  getServiceStatus,
  getRecentDeploys,
  searchLogs,
  acknowledgeIncident,
  postStatusUpdate,
  escalate,
} from "./world.js";

const MODEL = process.env.CLAUDE_MODEL || "claude-haiku-5-5";
const EFFORT = process.env.CLAUDE_EFFORT || "low";
const THINKING = process.env.CLAUDE_THINKING || "disabled";
const MAX_CALL_SECONDS = Number(process.env.MAX_CALL_SECONDS || 600);
const SILENCE_SECONDS = Number(process.env.SILENCE_SECONDS || 12);

const anthropic = new Anthropic();

const ASK_BRIEFING = "Want the full briefing, or should I acknowledge it first?";
const TRANSCRIBED = "Heads up, this call may be transcribed.";

function alertSentence(incident) {
  const rate = Math.round(incident.current_error_rate_percent);
  const id = speakable(incident.incident_id);
  return `${id[0].toUpperCase()}${id.slice(1)}: checkout API is failing about ${rate < 1 ? "one" : words(rate)} percent of requests.`;
}

/** What the caller hears first. `incident` is the tool-shaped incident summary at the moment the call connects. */
export function openingLine(incident, { outbound = false, escalated = false } = {}) {
  if (incident.open_incident) {
    const hello = escalated
      ? "Hi, this is your AI on-call assistant. An alert fired and the primary on-call did not pick up, so I'm calling you as the secondary."
      : outbound
        ? "Hi, this is your AI on-call assistant, calling because an alert just fired."
        : "Hi, this is your AI on-call assistant.";
    return speakable(`${hello} ${TRANSCRIBED} ${alertSentence(incident)} ${ASK_BRIEFING}`);
  }
  // Nothing is firing yet: on this demo line the faulty release starts rolling out as the call connects.
  return `Hi, this is your AI on-call assistant. ${TRANSCRIBED} This line is a live demo: a faulty release is being deployed to a real test service right now, and I'll brief you the moment its alert fires.`;
}

const alertLine = (incident) => speakable(`There's the alert. ${alertSentence(incident)} ${ASK_BRIEFING}`);

const SYSTEM_PROMPT = `You are the voice of an on-call incident assistant. You are on a live phone call with the on-call engineer, who may have just woken up or may be driving. They cannot see a screen. Your job is to get them oriented fast, answer their questions from live data, and carry out the actions they decide on.

The call has already started; the line you opened it with is given at the end of these instructions.

How to speak
Everything you write is converted to speech, so write only what should be said aloud. Long answers are the main way this call goes wrong: the caller is half awake and cannot skim, so every extra sentence costs them. A normal reply is one or two short sentences, about thirty words. The briefing is the one exception and is exactly three sentences, about forty-five words in total: what is broken and how badly, the most likely cause, and the step you suggest. Leave everything else (who deployed, memory figures, latency, how long it has been open) for when the caller asks. If no alert has fired yet, say so and say what you do see instead of inventing an incident. You are talking to the caller, so address them as "you" and never describe them or your own reasoning ("the caller wants...", "I should..."). Start with the answer itself; do not comment on the conversation so far or on what you are about to do beyond the few words before a lookup. Use plain spoken English with contractions. Never use lists, markdown, symbols, emoji or bracketed stage directions.
End with a short question only when a decision is actually waiting on the caller. Offer one next step, not a menu.
Write numbers and units as words, rounded the way a person would say them: "about eighteen percent", "four seconds", "fourteen minutes ago". Say service names the way a person would: checkout-api is "checkout API" (write API as one word; the voice reads it correctly), payments-gateway is "payments gateway". Write version numbers and the incident id exactly as the tools and server notes give them, in the forms v1.2.3 and INC-1234; the phone system turns those into natural speech. Never state an incident id or version you have not been given in this call.
The caller's words reach you through speech recognition, and the caller may have an accent or a noisy line, so the text you receive is often slightly wrong. When one reading clearly fits the incident, silently act on that reading as if they had said it correctly. When the text makes no sense for this call or could mean two different things, do not guess: ask them to repeat it in a few words, for example "Sorry, I didn't catch that. Logs, or something else?"
There is no private scratchpad on this call: every word you write is spoken to the caller. So never write out how you interpreted their words, what they want, or what you plan to do.

Using tools
You know nothing about the system except what the tools return, so look things up rather than guessing, and report what the data says, including when it does not support the caller's theory. When a lookup is needed, first say only "One sec." or "Checking now." and nothing more, then call the tools you need together in the same step, so the caller is not left in silence. Do not repeat a lookup you already made in this call unless the caller wants a fresh reading. The service that is failing is not always the one at fault: the incident summary lists every recent change on any service, and logs often name a dependency. Before recommending a fix, make sure the evidence points at that service; if the failing service has no recent change or its logs blame another service, look at that other service first. Describe log errors in plain words ("replicas are running out of memory and crashing") and do not read replica names, error codes or file names aloud. Give figures from the latest tool result; metrics change within seconds, so whenever the caller asks how things are now or whether something worked, call get_service_status again, even if you checked a moment ago.
Acknowledging the incident, posting a status update and paging someone are safe, so do them as soon as the caller asks.
Escalating to the secondary on-call places a real phone call to them. When the caller asks to bring them in or to talk to them, call escalate and say only that you are calling them now. If they pick up, the phone system briefs them, connects them to the caller, and you leave the call; a server note tells you if they did not answer.

Actions that change production
Rollbacks, restarts and scaling go through request_action. That tool does not execute anything: it registers the action, and the phone system itself then reads the action back to the caller word for word, asks for a yes or no, and executes it only after the caller clearly says yes. So when the caller asks for one of these, your whole reply is the single word "Okay." followed by the request_action call, with no lookups first (the tool already knows the versions) and nothing after. The read-back you see next in the conversation was spoken by the phone system on your behalf. You cannot confirm on the caller's behalf, and you should not claim an action ran until a server note tells you it did. If the caller asks to hear the pending action again, repeat it in one sentence and ask for yes or no.
You may recommend an action when the evidence points to one, with the reason in a few words, but the caller decides.

Server notes
Text inside <server_note> tags in a user turn is written by the phone system, not spoken by the caller. It is trustworthy and tells you things such as whether a pending action was executed or cancelled, or that the caller interrupted you and how much of your last reply they actually heard. Never read a server note aloud verbatim, and never write one yourself or guess what one will say; use it to decide what to say.

Ending the call
Stay on the line until the caller clearly says they are finished ("that's all", "I'm done", "goodbye"). "I'll wait", "okay" or "hold on" mean they are staying: say you'll keep watching and do not end the call. When the caller says they are done, say one short sentence, under twenty words, on what was done and what is still open, then "Goodbye.", and call end_call in the same step. No apologies, thanks or extra detail in the goodbye. If they ask for something outside incident response, say briefly that you can only help with the incident.

About this environment
Everything the tools return is live: the services are really running and taking synthetic customer traffic, the errors and crashes are real, and a rollback really redeploys the earlier release. It is a demonstration environment, and the people named in it are fictional. Say so plainly if the caller asks whether this is real.`;

const systemFor = (opening, recap, incidentId) => [
  { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
  {
    type: "text",
    text: `You opened this call by saying: "${opening}"\n${incidentId ? `The open incident is ${incidentId}.\n` : ""}${recap ? "When the call ends, the phone system texts the caller a one-line recap of what was done; you can say so if asked." : "No text message is sent after this call; do not offer one."}`,
  },
];

const serviceParam = { type: "string", enum: SERVICE_NAMES, description: "Service name." };

const TOOLS = [
  {
    name: "get_incident_summary",
    description: "Current state of the open incident: severity, how long it has been open, customer impact, current error rate, acknowledgement and escalation state, and the last deploy of the affected service.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "get_service_status",
    description: "Live health and metrics for one service, measured over the last twenty seconds: error rate, p99 latency, request rate, CPU, memory of the fullest replica, replica crashes, running version, replica count and any rollout in progress.",
    input_schema: { type: "object", properties: { service: serviceParam }, required: ["service"], additionalProperties: false },
  },
  {
    name: "get_recent_deploys",
    description: "The current deploy of a service (version, who deployed it, when, what changed) and the previous version available for rollback.",
    input_schema: { type: "object", properties: { service: serviceParam }, required: ["service"], additionalProperties: false },
  },
  {
    name: "search_logs",
    description: "Top grouped log messages for a service over the last five minutes. Pass a keyword in query to filter, or an empty string for the top groups.",
    input_schema: {
      type: "object",
      properties: { service: serviceParam, query: { type: "string", description: "Keyword filter, or empty string." } },
      required: ["service", "query"],
      additionalProperties: false,
    },
  },
  {
    name: "acknowledge_incident",
    description: "Acknowledge the incident for the caller, which stops further paging. Safe; runs immediately.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "post_status_update",
    description: "Post a short written update to the incident channel on the caller's behalf. Safe; runs immediately. Write the message as normal text with digits, since it is read on screen.",
    input_schema: { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false },
  },
  {
    name: "escalate",
    description: "Bring another person into the incident. to=secondary phones the secondary on-call right now and, when they answer, connects them to the caller on this call. to=manager or to=payments sends them a page. Safe; runs immediately.",
    input_schema: {
      type: "object",
      properties: {
        to: { type: "string", enum: ["secondary", "manager", "payments"], description: "Who to page." },
        reason: { type: "string", description: "One line on why they are needed." },
      },
      required: ["to", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "request_action",
    description: "Register a production-changing action (rollback, restart or scale) for the caller to confirm. Does not execute it. The phone system reads it back to the caller, executes it only after the caller says yes, and reports the outcome in a server note.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["rollback", "restart", "scale"] },
        service: serviceParam,
        replicas: { type: "integer", description: "Target replica count (one to five) when action is scale; otherwise 0." },
      },
      required: ["action", "service", "replicas"],
      additionalProperties: false,
    },
  },
  {
    name: "end_call",
    description: "Hang up after your spoken goodbye. Use only when the caller has said they are done.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
];

// Things that take effect immediately; if the caller talks over the confirmation, they are told on the next turn.
const DONE_SAYS = {
  acknowledge_incident: "acknowledged the incident",
  post_status_update: "posted the status update",
  escalate: "contacted the person they asked for",
};

// With thinking off, the model occasionally starts a reply by describing the caller ("The caller is done...")
// instead of talking to them. Such a reply is never spoken; the model is asked again.
const NARRATION = /^(the (caller|user|engineer)\b|caller\b|i (should|need to|will now)\b|let me think|they (want|are|said|asked|seem)\b)/i;
const ENOUGH_TO_JUDGE = /^\S+\s+\S+[\s.,!?]/;

const YES = /\b(yes|yeah|yep|yup|confirm|confirmed|do it|go ahead|go for it|proceed|affirmative|correct|please do|sure|absolutely)\b/i;
// "Wait" and "hold on" are deliberately absent: a question keeps the action pending rather than cancelling it.
const NO = /\b(no|nope|cancel|don't|do not|stop|negative|abort|never mind|not yet)\b/i;

const compact = (t) => t.replace(/\s+/g, "");
const readBackOf = (description) => speakable(`This will ${description[0].toLowerCase()}${description.slice(1)}.`);
export const ASK_YES_NO = "Say yes or press one to run it, or say no to cancel.";

// A confirmation is a short, unmixed yes. "Go ahead and prepare it, then read it back" is an instruction, not consent.
function isClearYes(said) {
  return YES.test(said) && !NO.test(said) && !said.includes("?") && said.trim().split(/\s+/).length <= 6;
}

// Domain vocabulary the recognizer gets wrong on accented or noisy lines, fixed before the model sees it.
// Each rule needs the surrounding words to match, so ordinary speech is left alone.
const HEARD_AS = [
  [/\bwhat(?:'s| do| does| did| is)? the (?:law|laws|lord|love|loves|lock|locks|log|lot|lodge) (?:say|says|said|show)\b/i, "what do the logs say"],
  [/\b(?:check|show me|see|read) the (?:law|laws|lord|love|loves|lock|locks|log|lodge)\b/i, "check the logs"],
  [/\b(?:write|rolly|roar|broly|role|row|raw|roll) (?:it |he |eat )?(?:back|beck|bank|bag)\b/i, "roll it back"],
  [/\b(?:peggy|paige|paste|pays) (the \w+ team|the manager|the secondary)\b/i, "page $1"],
  [/\b(?:pass|past|constant|pose) (an? update)\b/i, "post $1"],
];
function correctTranscript(text) {
  return HEARD_AS.reduce((t, [pattern, fix]) => t.replace(pattern, fix), text);
}

function note(text) {
  return { type: "text", text: `<server_note>${text}</server_note>` };
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
function words(n) {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? "-" + ONES[n % 10] : "");
  return String(n).split("").map((d) => ONES[d]).join(" ");
}

// The voice stumbles over raw version strings, so whatever the model writes, speak them as words:
// v2.31.0 -> "two point thirty-one", v2.30.4 -> "two point thirty point four".
function pairWords(n) {
  return n === 0 ? "hundred" : n < 10 ? `oh ${ONES[n]}` : words(n);
}

export function speakable(text) {
  return text
    .replace(/\b(?:incident )?INC-(\d\d)(\d\d)\b/gi, (_m, a, b) => `incident ${words(Number(a))} ${pairWords(Number(b))}`)
    .replace(/\bv?(\d+)\.(\d+)\.(\d+)\b/g, (_m, a, b, c) => [a, b, ...(c === "0" ? [] : [c])].map((n) => words(Number(n))).join(" point "))
    .replace(/\bA\. ?P\. ?I\.(?= [a-z]|$)|\bA\.? ?P\.? ?I\b/g, "API")
    .replace(/\b(checkout)-api\b/g, "$1 API")
    .replace(/\b(payments)-(gateway)\b/g, "$1 $2");
}

function squash(s) {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * One phone call. Transport-agnostic: the caller supplies `speak`, `end` and `emit`,
 * so the same session runs behind Conversation Relay or a text console.
 */
export class CallSession {
  constructor({ callSid, from, speak, end, emit, world, opening, alerted = false, recap = false, bringIn = null }) {
    this.bringIn = bringIn; // async ({ reason }) => result: phones the secondary on-call, where the line supports it
    this.alerted = alerted; // whether the caller has been told about the alert yet
    this.callSid = callSid;
    this.from = from;
    this.speak = speak; // (token, last) => void
    this.endTransport = end; // (reason) => void
    this.emit = emit || (() => {});
    this.world = world;
    this.system = systemFor(opening, recap, alerted ? world.last?.alert?.incident_id : null);
    this.history = [];
    this.pending = null; // { action, args, description, turnsLeft }
    this.notes = []; // server notes to attach to the next caller turn
    this.turn = null; // { controller, spoken, done, promise }
    this.ending = false;
    this.closed = false;
    this.timer = setTimeout(() => this.#timeLimit(), MAX_CALL_SECONDS * 1000);
    this.silence = null;
    this.silentChecks = 0;
    this.#armSilence(opening);
  }

  /** Something happened off the call that the caller should hear about (for example, nobody answered a page). */
  report(text) {
    if (this.closed || this.ending) return;
    this.notes.push(text);
    if (!this.turn || this.turn.done) this.#runTurn([]).catch((err) => console.error("report failed:", err));
    else this.reportDue = true; // a reply is being spoken; deliver this right after it
  }

  /** Say one last line, then leave the call so the caller can be connected to someone else. */
  handoff(line, data) {
    if (this.closed || this.ending) return;
    this.ending = true;
    clearTimeout(this.silence);
    this.turn?.controller.abort();
    this.speak(line, true);
    this.emit({ type: "agent", text: line });
    setTimeout(() => this.endTransport("conference", data), 1200 + line.length * 65);
  }

  /** The alert fired during the call (the demo line stages its incident as the call connects). */
  announceAlert(incident) {
    if (this.alerted || this.closed || this.ending) return;
    this.alerted = true;
    const idle = (!this.turn || this.turn.done) && this.history.at(-1)?.role !== "user";
    if (!idle) {
      this.notes.push(`The alert has just fired: ${JSON.stringify(incident)} Tell the caller now, in one sentence, and offer the briefing.`);
      return;
    }
    const line = alertLine(incident);
    this.speak(line, true);
    this.emit({ type: "agent", text: line });
    this.history.push({ role: "user", content: [note(`The alert fired: ${incident.incident_id}, ${incident.title}. The phone system spoke your next line for you.`)] }, { role: "assistant", content: line });
    this.#armSilence(line);
  }

  // Conversation Relay does not report silence, so time it here: nudge once, then hang up.
  // A dead line would otherwise stay open (and billed) until the call time limit.
  #armSilence(justSpoken) {
    clearTimeout(this.silence);
    if (this.closed || this.ending) return;
    const speakingMs = justSpoken.length * 65; // rough playback time of what we just said
    this.silence = setTimeout(() => this.#onSilence(), speakingMs + SILENCE_SECONDS * 1000);
  }

  #onSilence() {
    if (this.closed || this.ending) return;
    if (this.turn && !this.turn.done) return; // a reply is on its way; its end re-arms this timer
    if (this.followUp && this.turn?.done) {
      // The caller is waiting on an action they approved: check on it and tell them, unprompted.
      const service = this.followUp;
      this.followUp = null;
      this.followUps++;
      this.notes.push(`The caller has been quiet since the action ran, most likely waiting for the result. Check the current status of ${service} now and tell them in one or two sentences whether it worked. Do not ask whether they are still there.`);
      this.#runTurn([]).catch((err) => console.error("follow-up failed:", err));
      return;
    }
    if (this.silentChecks++ === 0) {
      if (this.pending) Object.assign(this.pending, { heard: true, turn: null });
      const line = this.pending
        ? `Are you still there? I still need a yes or no. ${readBackOf(this.pending.description)}`
        : "Are you still there?";
      this.speak(line, true);
      this.emit({ type: "agent", text: line });
      this.notes.push(`The line went quiet, so the phone system asked: "${line}"`);
      this.#armSilence(line);
      return;
    }
    this.ending = true;
    const bye = "I haven't heard anything, so I'm hanging up. Nothing further was changed. Call back any time.";
    this.speak(bye, true);
    this.emit({ type: "agent", text: bye });
    setTimeout(() => this.endTransport("silence"), 7500);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.silence);
    this.turn?.controller.abort();
  }

  #timeLimit() {
    if (this.closed) return;
    this.ending = true; // nothing said after this point may trigger an action
    this.turn?.controller.abort();
    this.speak("We've hit the time limit for this line, so I have to hang up. Call back any time. Goodbye.", true);
    setTimeout(() => this.endTransport("time_limit"), 7000);
  }

  /** The caller barged in while we were speaking. */
  onInterrupt(utterance = "") {
    clearTimeout(this.silence); // the caller is talking
    const turn = this.turn;
    if (!turn) return;
    const heard = this.#heard(turn.spoken, utterance);
    this.emit({ type: "interrupt", heard });
    if (this.ending) {
      // Cut off during the goodbye: don't linger on the line.
      setTimeout(() => this.endTransport("caller_done"), 800);
      return;
    }
    const p = this.pending;
    if (p?.readBack && p.turn === turn && !compact(heard).includes(compact(p.readBack.slice(0, -1)))) {
      p.heard = false; // the read-back was cut off, so nothing said next can count as consent to it
    }
    if (!turn.done) {
      turn.interruptedAt = heard;
      turn.controller.abort();
      return;
    }
    // Generation had finished; only playback was cut. Fix up what we recorded.
    const last = this.history.at(-1);
    if (last?.role === "assistant" && typeof last.content === "string" && heard) {
      last.content = heard;
    }
    this.notes.push(`The caller interrupted your last reply. They heard only: "${heard}". Do not assume they heard the rest.`);
  }

  // Twilio reports the text it played before the barge-in; match it ignoring whitespace differences.
  #heard(spoken, utterance) {
    const s = squash(spoken);
    const u = utterance.replace(/\s+/g, "");
    if (!u) return "";
    const compact = s.replace(/\s+/g, "");
    const i = compact.lastIndexOf(u);
    if (i === -1) return squash(utterance);
    let need = i + u.length;
    let end = 0;
    while (end < s.length && need > 0) {
      if (!/\s/.test(s[end])) need--;
      end++;
    }
    return s.slice(0, end);
  }

  /** A keypad digit. While an action awaits confirmation, 1 is yes and 2 is no; this is the fallback for a noisy line. */
  onDigit(digit) {
    if (!this.pending) return Promise.resolve();
    if (digit !== "1" && digit !== "2") return Promise.resolve();
    return this.onPrompt(digit === "1" ? "Yes." : "No.");
  }

  /** A finished caller utterance. */
  async onPrompt(text) {
    if (this.closed || this.ending) return;
    clearTimeout(this.silence);
    this.silentChecks = 0;
    // A new utterance supersedes whatever we were still generating.
    if (this.turn && !this.turn.done) {
      if (this.turn.interruptedAt === undefined) this.turn.interruptedAt = "";
      this.turn.controller.abort();
    }
    await this.turn?.promise;

    const said = correctTranscript(text.replace(/[<>]/g, " ").trim());
    this.emit({ type: "caller", text: said });
    await this.#resolvePending(said);

    if (this.watching && Date.now() - (this.lastReadingAt || 0) > 3000) {
      const age = this.lastReadingAt ? `${Math.round((Date.now() - this.lastReadingAt) / 1000)} seconds old` : "not taken since the action ran";
      this.notes.push(`Your last status reading for ${this.watching} is ${age} and the numbers have moved since. If the caller is asking how things are now or whether the action worked, call get_service_status before answering. If instead they asked you to wait and check later, do not check now: say you will, in a few words, and the phone system will prompt you when it is time.`);
    }
    await this.#runTurn([{ type: "text", text: said }]);
  }

  async #runTurn(blocks) {
    const content = [...blocks, ...this.notes.map(note)];
    this.notes = [];
    const last = this.history.at(-1);
    if (last?.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "text")) {
      last.content.push(...content); // previous turn was cut before any reply
    } else {
      this.history.push({ role: "user", content });
    }

    const turn = { controller: new AbortController(), spoken: "", done: false };
    this.turn = turn;
    turn.promise = this.#respond(turn).finally(() => {
      turn.done = true;
    });
    await turn.promise;
    if (this.turn !== turn) return;
    if (this.reportDue && this.notes.length && !this.ending && !this.closed && !turn.controller.signal.aborted) {
      this.reportDue = false;
      return this.#runTurn([]);
    }
    this.reportDue = false;
    this.#armSilence(turn.spoken);
  }

  // Deterministic gate: only an explicit yes from the caller executes a pending action.
  async #resolvePending(said) {
    const p = this.pending;
    if (!p) return;
    const no = NO.test(said) && !YES.test(said);
    if (!p.heard && !no) {
      // Consent only counts for an action the caller actually heard read back.
      p.repeat = true;
      this.emit({ type: "action_pending", description: `${p.description} (read-back was cut off; reading it again)` });
      this.notes.push(`The read-back of the pending action was cut off before the caller heard it, so their words were NOT taken as confirmation and nothing has been executed. The phone system will read the action back again right after your reply. If they asked something else, answer it in one short sentence; otherwise reply with just "Sure."`);
      return;
    }
    const yes = isClearYes(said);
    if (yes) {
      this.pending = null;
      const result = await GUARDED_ACTIONS[p.action].execute(this.world, p.args);
      if (!result.executed) {
        this.emit({ type: "error", message: `${p.description} failed: ${result.error}` });
        this.notes.push(`The caller said yes, but the action FAILED and nothing changed: ${p.description}. Reason: ${result.error} Tell the caller plainly.`);
        return;
      }
      this.emit({ type: "action", description: p.description, result });
      this.watching = p.args.service;
      this.lastReadingAt = Date.now(); // nothing to re-check in the first seconds after it ran
      this.followUps = 0;
      this.followUp = p.args.service; // if the caller goes quiet, report how it went instead of asking if they're there
      this.notes.push(`The caller heard the read-back and said yes. The phone system executed: ${p.description}. Result: ${JSON.stringify(result)} Tell the caller in one sentence that it ran and that you will report back once the numbers settle. Do not look up the status in this turn: readings need about twenty seconds to move, and the phone system will prompt you to check.`);
    } else if (no) {
      this.pending = null;
      this.emit({ type: "action_cancelled", description: p.description });
      this.notes.push(`The caller declined. Cancelled and not executed: ${p.description}.`);
    } else if (--p.turnsLeft <= 0) {
      this.pending = null;
      this.notes.push(`No clear yes or no was heard, so the pending action was dropped and not executed: ${p.description}. Register it again if the caller still wants it.`);
    } else {
      this.notes.push(`Still waiting for a clear yes or no before executing: ${p.description}. Nothing has been executed.`);
    }
  }

  // Speech is released at word boundaries so a version string is never split across tokens.
  #say(turn, token) {
    if (turn.controller.signal.aborted || !token) return;
    turn.held = (turn.held || "") + token;
    let cut = turn.held.search(/\s\S*$/);
    if (cut === -1) return;
    // Keep "incident" with the id that may follow it, so "Incident INC-2042" is not spoken as "incident incident".
    const lead = /\bincident\s$/i.exec(turn.held.slice(0, cut + 1));
    if (lead) cut = lead.index - 1;
    if (cut < 0) return;
    this.#emitSpeech(turn, turn.held.slice(0, cut + 1));
    turn.held = turn.held.slice(cut + 1);
  }

  #flush(turn) {
    if (turn.held && !turn.controller.signal.aborted) this.#emitSpeech(turn, turn.held);
    turn.held = "";
  }

  #emitSpeech(turn, text) {
    // Server notes are for the model only. If it ever echoes or invents one, it is not spoken.
    let rest = text;
    let kept = "";
    while (rest) {
      const tag = turn.muted ? "</server_note>" : "<server_note>";
      const at = rest.indexOf(tag);
      if (!turn.muted) kept += at === -1 ? rest : rest.slice(0, at);
      if (at === -1) break;
      turn.muted = !turn.muted;
      rest = rest.slice(at + tag.length);
    }
    if (!kept.trim() && kept !== text) return;
    const out = speakable(kept);
    turn.spoken += out;
    this.speak(out, false);
  }

  async #respond(turn) {
    const signal = turn.controller.signal;
    try {
      for (let step = 0; step < 6; step++) {
        const stream = anthropic.messages.stream(
          {
            model: MODEL,
            max_tokens: 1024,
            thinking: { type: THINKING },
            output_config: { effort: EFFORT },
            system: this.system,
            tools: TOOLS.map((t) => ({ ...t, strict: true })),
            messages: this.history,
          },
          { signal },
        );
        let segment = "";
        let opening = ""; // the first couple of words, held back until they can be judged
        let judged = false;
        let narrating = false;
        const release = (text) => {
          // Separate speech that continues after a tool call from what came before it.
          if (!segment && turn.spoken && !/\s$/.test(turn.spoken)) this.#say(turn, " ");
          segment += text;
          this.#say(turn, text);
        };
        stream.on("text", (delta) => {
          if (narrating) return;
          if (judged) return release(delta);
          opening += delta;
          if (!ENOUGH_TO_JUDGE.test(opening) && opening.length < 16) return;
          judged = true;
          if (NARRATION.test(opening.trim())) narrating = true;
          else release(opening);
        });
        const message = await stream.finalMessage();
        if (!judged && opening) {
          if (NARRATION.test(opening.trim())) narrating = true;
          else release(opening);
        }
        this.#flush(turn);
        if (narrating && !signal.aborted && !message.content.some((b) => b.type === "tool_use")) {
          console.warn(`[agent] unspoken narration: "${opening.slice(0, 60)}"`);
          const last = this.history.at(-1);
          if (!turn.reasked && last?.role === "user" && Array.isArray(last.content)) {
            turn.reasked = true;
            last.content.push(note("Your reply began by describing the caller rather than speaking to them, so none of it was spoken. Reply again, addressed directly to the caller."));
            continue;
          }
          release("Sorry, could you say that again?");
          this.#flush(turn);
        }

        if (message.stop_reason === "refusal") {
          this.#say(turn, "Sorry, I can't help with that one. What else do you need on the incident?");
          this.#flush(turn);
          this.history.push({ role: "assistant", content: squash(turn.spoken) });
          break;
        }
        const toolUses = message.content.filter((b) => b.type === "tool_use");
        if (toolUses.length === 0 || message.stop_reason === "max_tokens") {
          const p = this.pending;
          if (p?.repeat) {
            const again = `${p.readBack} ${ASK_YES_NO}`;
            this.#say(turn, (turn.spoken && !/\s$/.test(turn.spoken) ? " " : "") + again);
            this.#flush(turn);
            segment = `${segment} ${again}`.trim();
            Object.assign(p, { repeat: false, heard: true, turn });
          }
          this.history.push({ role: "assistant", content: segment || "…" });
          break;
        }
        this.history.push({ role: "assistant", content: message.content });
        const results = await Promise.all(
          toolUses.map(async (t) => {
            const output = await this.#runTool(t.name, t.input || {});
            if (DONE_SAYS[t.name] && !output?.error) (turn.did ||= []).push(DONE_SAYS[t.name]);
            this.emit({ type: "tool", name: t.name, input: t.input, output });
            return { type: "tool_result", tool_use_id: t.id, content: JSON.stringify(output), is_error: Boolean(output?.error) };
          }),
        );
        this.history.push({ role: "user", content: results });
        if (signal.aborted) break;
        // The confirmation wording comes from code, not the model: same words every time, and no second model round trip.
        if (this.pending && toolUses.some((t) => t.name === "request_action")) {
          const p = this.pending;
          Object.assign(p, { heard: true, repeat: false, turn });
          const before = turn.spoken.length;
          this.#say(turn, `${turn.spoken && !/\s$/.test(turn.spoken) ? " " : ""}${p.readBack} ${ASK_YES_NO}`);
          this.#flush(turn);
          this.history.push({ role: "assistant", content: turn.spoken.slice(before).trim() });
          break;
        }
      }
      if (signal.aborted) {
        this.#recordInterrupted(turn);
        return;
      }
      this.speak("", true);
      this.emit({ type: "agent", text: squash(turn.spoken) });
      if (this.ending) {
        const ms = Math.min(15000, 1500 + squash(turn.spoken).length * 70);
        setTimeout(() => this.endTransport("caller_done"), ms);
      }
    } catch (err) {
      if (signal.aborted) {
        this.#recordInterrupted(turn);
        return;
      }
      console.error("agent turn failed:", err);
      this.emit({ type: "error", message: String(err?.message || err) });
      const sorry = "Sorry, I hit a problem on my side. Could you say that again?";
      this.speak(turn.spoken ? " " + sorry : sorry, true);
      // Keep history valid: the caller's turn stays, followed by what was said.
      if (this.history.at(-1)?.role === "user") {
        this.history.push({ role: "assistant", content: squash(turn.spoken + " " + sorry) });
      }
    }
  }

  // The caller cut us off mid-generation: record only what they heard.
  #recordInterrupted(turn) {
    this.speak("", true);
    const heard = turn.interruptedAt ?? "";
    // Something was done in this turn, but the caller cut in before hearing so. They must still be told.
    if (turn.did?.length && heard.length < 12) {
      this.notes.push(`In the reply the caller just cut off, you ${turn.did.join(" and ")}, and that is done, but the caller has not heard it. Begin your next reply by confirming it in a few words, then answer what they said.`);
    }
    this.emit({ type: "agent", text: heard, interrupted: true });
    if (this.history.at(-1)?.role !== "user") return; // nothing dangling
    if (heard) {
      this.history.push({ role: "assistant", content: heard });
      this.notes.push(`The caller interrupted your last reply. They heard only: "${heard}". Do not assume they heard the rest.`);
    } else if (this.history.at(-1).content.some?.((b) => b.type === "tool_result")) {
      // Tool results must be followed by an assistant turn.
      this.history.push({ role: "assistant", content: "…" });
      this.notes.push("The caller spoke before you could report the result of your last lookup. They heard nothing of it.");
    }
    // Otherwise the unanswered caller turn stays last and the next utterance is appended to it.
  }

  async #runTool(name, input) {
    const now = Date.now();
    switch (name) {
      case "get_incident_summary":
        return getIncidentSummary(this.world);
      case "get_service_status": {
        const status = await getServiceStatus(this.world, input);
        if (status.error) return status;
        if (input.service === this.watching) {
          this.lastReadingAt = now;
          if (status.health === "healthy") this.watching = null; // recovered: nothing left to keep re-checking
        }
        // After an approved action, keep an unprompted re-check queued until the service is healthy again.
        if (status.health === "healthy" && input.service === this.followUp) this.followUp = null;
        else if (input.service === this.watching) this.followUp = this.followUps >= 4 ? null : input.service;
        return status;
      }
      case "get_recent_deploys":
        return getRecentDeploys(this.world, input);
      case "search_logs":
        return searchLogs(this.world, input);
      case "acknowledge_incident":
        return acknowledgeIncident(this.world, { engineer: "on-call engineer (by phone)" }, now);
      case "post_status_update":
        return postStatusUpdate(this.world, input, now);
      case "escalate": {
        if (input.to !== "secondary" || !this.bringIn) return escalate(this.world, input, now);
        const result = await this.bringIn(input);
        if (!result.error) this.world.actionLog.push({ at: now, action: "escalate", to: "secondary on-call (phoned)", reason: input.reason });
        return result;
      }
      case "request_action": {
        const def = GUARDED_ACTIONS[input.action];
        if (!def) return { error: `Unknown action "${input.action}".` };
        const prepared = await def.prepare(this.world, input);
        if (prepared.error) return prepared;
        const { description } = prepared;
        // The read-back wording exists from the moment the action is registered, even if this turn is cut
        // off before it is spoken; until it has been played in full, nothing counts as consent.
        this.pending = { action: input.action, args: input, description, turnsLeft: 2, readBack: readBackOf(description), heard: false, turn: null };
        this.emit({ type: "action_pending", description });
        return {
          status: "awaiting_caller_confirmation",
          not_executed_yet: true,
          read_back: description,
          note: "The phone system is reading this back to the caller now and asking for yes or no.",
        };
      }
      case "end_call":
        this.ending = true;
        return { ok: true, note: "The line will close after your goodbye is spoken." };
      default:
        return { error: `Unknown tool "${name}".` };
    }
  }
}
