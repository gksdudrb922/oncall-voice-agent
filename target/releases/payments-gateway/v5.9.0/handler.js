// payments-gateway 5.9.0: larger payments now get a step-up risk check before the session opens, and a
// check that fails is retried.
//
// The defect this release ships with: the risk service is not reachable from this environment, every
// step-up check fails, and the retry has no limit. Sessions for larger payments never open; the callers
// give up waiting.
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const FEATURE_BYTES = Number(process.env.SESSION_FEATURE_BYTES || 750_000);
const STEP_UP_ABOVE = 150;
const GIVE_UP_MS = 15_000; // the request has long been abandoned by then; stop so nothing piles up

export async function warmUp() {
  await sleep(300);
}

async function stepUpCheck(ctx, customerId) {
  const started = Date.now();
  for (let attempt = 1, wait = 250; Date.now() - started < GIVE_UP_MS; attempt++, wait = Math.min(wait * 2, 2000)) {
    await sleep(40); // the connection attempt
    ctx.log("WARN", `step-up risk check failed for ${customerId}: risk service unreachable; retry ${attempt} in ${wait} ms`);
    await sleep(wait);
  }
  return false;
}

export async function handle(req, ctx) {
  if (req.path !== "/sessions") return { status: 404, error: "not found" };
  const { customerId, amount } = req.body || {};
  if (!customerId || !(amount > 0)) return { status: 400, error: "customerId and amount are required" };
  if (amount > STEP_UP_ABOVE && !(await stepUpCheck(ctx, customerId))) return { status: 503, error: "step-up risk check unavailable" };
  await sleep(30 + Math.random() * 50); // round trip to the card network
  return {
    status: 200,
    body: { token: randomUUID(), customerId, fraudFeatures: randomBytes(FEATURE_BYTES).toString("base64") },
  };
}
