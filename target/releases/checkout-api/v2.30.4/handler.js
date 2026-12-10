// checkout-api 2.30.4: confirms a checkout. Payment tokens are cached per customer in a small bounded cache.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_TOKENS = 500;
const tokens = new Map(); // customerId -> token, oldest evicted first

export async function warmUp() {
  await sleep(1000); // load configuration and open connections
}

export async function handle(req, ctx) {
  if (req.path !== "/checkout/confirm") return { status: 404, error: "not found" };
  const { cartId, customerId, amount } = req.body || {};
  if (!cartId || !customerId || !(amount > 0)) return { status: 400, error: "cartId, customerId and amount are required" };

  let token = tokens.get(customerId);
  if (!token) {
    const session = await ctx.call("payments-gateway", "/sessions", { customerId, amount });
    if (session.status !== 200) return { status: 502, error: "payments gateway unavailable" };
    token = session.body.token;
    tokens.set(customerId, token);
    if (tokens.size > MAX_TOKENS) tokens.delete(tokens.keys().next().value);
  }
  await sleep(5 + Math.random() * 10); // write the order
  return { status: 200, body: { orderId: randomUUID(), cartId } };
}
