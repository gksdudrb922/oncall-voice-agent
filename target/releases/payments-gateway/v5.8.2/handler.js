// payments-gateway: opens a payment session for a customer. The session carries the token checkout needs
// plus the fraud-model features the gateway computed for it, which makes it about a megabyte.
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const FEATURE_BYTES = Number(process.env.SESSION_FEATURE_BYTES || 750_000);

export async function warmUp() {
  await sleep(300);
}

export async function handle(req) {
  if (req.path !== "/sessions") return { status: 404, error: "not found" };
  const { customerId, amount } = req.body || {};
  if (!customerId || !(amount > 0)) return { status: 400, error: "customerId and amount are required" };
  await sleep(30 + Math.random() * 50); // round trip to the card network
  return {
    status: 200,
    body: { token: randomUUID(), customerId, fraudFeatures: randomBytes(FEATURE_BYTES).toString("base64") },
  };
}
