// Talk to the agent in text, without a phone call or Twilio charges.
//   npm run chat                      interactive
//   npm run chat -- "line 1" "line 2" scripted ("wait:20" pauses for twenty seconds)
// The environment is real: a faulty release is deployed and the call starts once its alert fires.
import readline from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { CallSession, openingLine } from "../src/agent.js";
import { startOps, ops } from "../src/ops.js";
import { createWorld, getIncidentSummary } from "../src/world.js";

await startOps();
const lease = await ops.lease("text-console", { scenario: process.env.SCENARIO }); // SCENARIO=leak | gateway, default random
if (lease.error) {
  console.error(lease.error);
  process.exit(1);
}
const world = createWorld(lease.env, lease);
process.stdout.write("[faulty release deployed; waiting for the alert");
let incident = await getIncidentSummary(world);
while (!incident.open_incident) {
  await sleep(1000);
  process.stdout.write(".");
  incident = await getIncidentSummary(world);
}
console.log(` fired after ${lease.incident_staged_seconds_ago + world.last.incident_staged_seconds_ago}s]`);
const opening = openingLine(incident, { outbound: true });
async function hangUp(reason) {
  console.log(`[call ended: ${reason}]`);
  session.close();
  await ops.release(lease.env);
  process.exit(0);
}

const verbose = process.env.CHAT_VERBOSE !== "0";
let t0 = 0;
let first = true;
const session = new CallSession({
  callSid: "CA-text",
  from: "console",
  speak(token, last) {
    if (first && token) {
      process.stdout.write(`agent (${Date.now() - t0}ms to first token)> `);
      first = false;
    }
    process.stdout.write(token);
    if (last) process.stdout.write("\n");
  },
  world,
  opening,
  alerted: true,
  end: hangUp,
  emit(e) {
    if (!verbose) return;
    if (e.type === "tool") console.log(`\n  [tool ${e.name} ${JSON.stringify(e.input)} -> ${JSON.stringify(e.output).slice(0, 160)}]`);
    else if (e.type.startsWith("action")) console.log(`\n  [${e.type}: ${e.description}]`);
    else if (e.type === "error") console.log(`\n  [error: ${e.message}]`);
  },
});

async function turn(line) {
  t0 = Date.now();
  first = true;
  await session.onPrompt(line);
}

console.log(`agent> ${opening}`);
const scripted = process.argv.slice(2);
if (scripted.length) {
  for (const line of scripted) {
    const pause = /^wait:(\d+)$/.exec(line);
    if (pause) {
      await sleep(Number(pause[1]) * 1000);
      continue;
    }
    console.log(`you> ${line}`);
    await turn(line);
    if (session.ending) break;
  }
  if (!session.ending) await hangUp("script finished");
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const line = (await rl.question("you> ")).trim();
    if (!line) continue;
    await turn(line);
  }
}
