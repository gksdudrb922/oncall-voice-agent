// Speech-recognition profiles for Conversation Relay, and a read-aloud test to compare them.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const STT_PROFILES = {
  "deepgram-nova-3": { transcriptionProvider: "Deepgram", speechModel: "nova-3-general" },
  "deepgram-flux": { transcriptionProvider: "Deepgram", speechModel: "flux" },
  "google-telephony": { transcriptionProvider: "Google", speechModel: "telephony" },
  "google-long": { transcriptionProvider: "Google", speechModel: "long" },
};
export const DEFAULT_STT = STT_PROFILES[process.env.STT_PROFILE] ? process.env.STT_PROFILE : "deepgram-nova-3";

// The phrases an on-call engineer says in the demo, including the ones that were misheard on real calls.
export const TEST_SENTENCES = [
  "Give me the briefing.",
  "What do the logs say?",
  "Who deployed it?",
  "Acknowledge the incident.",
  "Roll it back.",
  "Yes.",
  "Did it work?",
  "Post an update to the channel.",
  "Restart payments gateway.",
  "Page the database team.",
  "That's all, thanks.",
];
export const DICTATION_GREETING = "Speech test. Read each sentence on the screen, with a short pause after each one. Hang up when you finish. Go ahead.";

const RESULTS = fileURLToPath(new URL("../data/stt-results.jsonl", import.meta.url));

const wordsOf = (t) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

// Word error rate over the whole reading, so it does not matter how the recognizer split the turns.
export function score(heard) {
  const expected = wordsOf(TEST_SENTENCES.join(" "));
  const got = wordsOf(heard.join(" "));
  const errors = editDistance(expected, got);
  const all = heard.map((h) => wordsOf(h).join(" "));
  const exact = TEST_SENTENCES.filter((s) => all.includes(wordsOf(s).join(" "))).length;
  return { words: expected.length, wordErrors: errors, wordErrorRate: Math.round((errors / expected.length) * 1000) / 10, sentencesExact: exact, sentences: TEST_SENTENCES.length };
}

export async function saveResult(result) {
  await mkdir(fileURLToPath(new URL("../data/", import.meta.url)), { recursive: true });
  await appendFile(RESULTS, JSON.stringify(result) + "\n");
}

export async function loadResults() {
  try {
    return (await readFile(RESULTS, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** A call that only listens: no model, no replies. Records what the recognizer heard. */
export class DictationSession {
  constructor({ callSid, profile, line, end, emit }) {
    Object.assign(this, { callSid, profile, line, emit, heard: [], startedAt: Date.now() });
    this.timer = setTimeout(() => end("test_time_limit"), 180_000);
  }
  async onPrompt(text) {
    this.heard.push(text);
    this.emit({ type: "caller", text });
  }
  onInterrupt() {}
  close() {
    clearTimeout(this.timer);
  }
  result() {
    return { at: new Date().toISOString(), profile: this.profile, line: this.line, seconds: Math.round((Date.now() - this.startedAt) / 1000), heard: this.heard, ...score(this.heard) };
  }
}
