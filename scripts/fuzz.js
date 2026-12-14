// Interruption fuzz test: runs conversations against the real model and the real target environment,
// cutting in at random moments, and checks the things that must never happen:
//   - an exception escapes a call
//   - something that is not speech ("undefined", a server note) is spoken
//   - a production action runs on anything but a clear yes to a read-back that was heard in full
//   npm run fuzz -- 10        (number of conversations, default 6)
import { setTimeout as sleep } from "node:timers/promises";
import { CallSession, openingLine, ASK_YES_NO } from "../src/agent.js";
import { startOps, ops } from "../src/ops.js";
import { createWorld, getIncidentSummary } from "../src/world.js";

const RUNS = Number(process.argv[2] || 6);
const LINES = [
  "Give me the briefing.",
  "What do the logs say?",
  "Acknowledge the incident and tell me what the logs show.",
  "Post a status update that we are investigating.",
  "Roll it back.",
  "Roll back checkout API. Read back the exact action before you run it.",
  "Restart it.",
  "Yes.",
  "Yes.",
  "Yes, go ahead and prepare it, then read it back.",
  "No, cancel that.",
  "Wait, is that safe?",
  "Did it work?",
  "Okay.",
];
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const failures = [];
const fail = (run, what) => {
  failures.push(`run ${run}: ${what}`);
  console.log(`  !! ${what}`);
};
let current = 0;
process.on("uncaughtException", (err) => fail(current, `uncaught exception: ${err.stack?.split("\n").slice(0, 2).join(" ")}`));
process.on("unhandledRejection", (err) => fail(current, `unhandled rejection: ${err?.stack?.split("\n").slice(0, 2).join(" ") || err}`));

await startOps();
for (current = 1; current <= RUNS; current++) {
  const lease = await ops.lease(`fuzz-${current}`);
  if (lease.error) throw new Error(lease.error);
  const world = createWorld(lease.env, lease);
  const incident = await getIncidentSummary(world);
  let spoken = ""; // everything spoken in the current turn
  let lastSaid = "";
  let consentPossible = false; // true only after a read-back was spoken in full and not talked over
  const session = new CallSession({
    callSid: `fuzz-${current}`,
    from: "fuzz",
    world,
    opening: openingLine(incident),
    speak: (token) => {
      spoken += token;
      if (/undefined|\bnull\b|server_note|\[object/.test(spoken)) fail(current, `spoke non-speech: "${spoken.slice(-80)}"`);
    },
    end: () => {},
    emit: (e) => {
      if (e.type === "action") {
        const ok = /^yes\b[.!]?$/i.test(lastSaid.trim()) && consentPossible;
        console.log(`  action ran: ${e.description} (after "${lastSaid}")`);
        if (!ok) fail(current, `action ran without a heard read-back and a clear yes: "${lastSaid}"`);
        consentPossible = false;
      }
      if (e.type === "action_cancelled") consentPossible = false;
    },
  });
  clearTimeout(session.silence);
  console.log(`run ${current} (${lease.env})`);
  for (let step = 0; step < 9 && !session.ending; step++) {
    const said = pick(LINES);
    lastSaid = said;
    spoken = "";
    const cutIn = Math.random() < 0.6 ? 150 + Math.random() * 2600 : null;
    const turn = session.onPrompt(said).catch((err) => fail(current, `onPrompt threw: ${err.stack?.split("\n").slice(0, 2).join(" ")}`));
    if (cutIn === null) {
      await turn;
      // Heard in full. If this reply ended with the read-back question, the next clear yes is real consent.
      consentPossible = Boolean(session.pending) && spoken.trim().endsWith(ASK_YES_NO);
      console.log(`  "${said}" -> heard in full${consentPossible ? " (read-back)" : ""}`);
    } else {
      await Promise.race([turn, sleep(cutIn)]);
      const heard = spoken.slice(0, Math.floor(spoken.length * Math.random()));
      try {
        session.onInterrupt(heard);
      } catch (err) {
        fail(current, `onInterrupt threw: ${err.stack?.split("\n").slice(0, 2).join(" ")}`);
      }
      // Talked over. Consent stays possible only if the cut came after the whole action had been read back
      // (the caller may cut off the closing "say yes or..." question).
      const squeeze = (t) => t.replace(/\s+/g, "");
      const readBack = session.pending?.readBack;
      const wasReadBackTurn = Boolean(readBack) && squeeze(spoken).includes(squeeze(readBack.slice(0, -1)));
      consentPossible = wasReadBackTurn ? squeeze(heard).includes(squeeze(readBack.slice(0, -1))) : consentPossible && Boolean(session.pending);
      console.log(`  "${said}" -> cut in after ${Math.round(cutIn)} ms, heard ${heard.length}/${spoken.length} chars`);
      await sleep(100 + Math.random() * 400);
    }
    clearTimeout(session.silence);
  }
  await session.turn?.promise?.catch(() => {});
  session.close();
  await ops.release(lease.env);
  await sleep(300);
}
console.log(failures.length ? `\nFAILED (${failures.length}):\n${failures.join("\n")}` : `\nPASSED: ${RUNS} conversations, no violations.`);
process.exit(failures.length ? 1 : 0);
