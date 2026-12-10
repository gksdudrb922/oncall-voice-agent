// Talk to the agent in text, without a phone call or Twilio charges.
//   npm run chat                      interactive
//   npm run chat -- "line 1" "line 2" scripted
import readline from "node:readline/promises";
import { CallSession, WELCOME_GREETING } from "../src/agent.js";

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
  end(reason) {
    console.log(`[call ended: ${reason}]`);
    session.close();
    process.exit(0);
  },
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

console.log(`agent> ${WELCOME_GREETING}`);
const scripted = process.argv.slice(2);
if (scripted.length) {
  for (const line of scripted) {
    console.log(`you> ${line}`);
    await turn(line);
    if (session.ending) break;
  }
  if (!session.ending) {
    session.close();
    process.exit(0);
  }
} else {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const line = (await rl.question("you> ")).trim();
    if (!line) continue;
    await turn(line);
  }
}
