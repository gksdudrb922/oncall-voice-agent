// checkout-api 2.31.0: keeps the whole payment session in process, keyed by cart, so that retrying the
// same cart skips the gateway round trip.
//
// The defect this release ships with: almost every checkout is a new cart, so the cache almost never
// hits, and nothing is ever evicted. Each replica keeps every session it has seen until it runs out of
// memory and dies.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const sessions = new Map(); // cartId -> full payment session

export async function warmUp() {
  await sleep(1000); // load configuration and open connections
}

export async function handle(req, ctx) {
  if (req.path !== "/checkout/confirm") return { status: 404, error: "not found" };
  const { cartId, customerId, amount } = req.body || {};
  if (!cartId || !customerId || !(amount > 0)) return { status: 400, error: "cartId, customerId and amount are required" };

  let session = sessions.get(cartId);
  if (!session) {
    const opened = await ctx.call("payments-gateway", "/sessions", { customerId, amount });
    if (opened.status !== 200) return { status: 502, error: "payments gateway unavailable" };
    session = opened.body;
    sessions.set(cartId, session);
  }
  await sleep(5 + Math.random() * 10); // write the order
  return { status: 200, body: { orderId: randomUUID(), cartId, token: session.token.slice(0, 8) } };
}
