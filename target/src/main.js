// The production environment the voice agent operates.
//
// Each environment runs real services as replicas (worker threads with a capped heap), takes real
// traffic over HTTP, and is changed through a small operations API: rolling deploys, restarts, scaling.
// Nothing here is scripted to look broken or fixed. Error rates, latency, memory and logs are measured
// from what the replicas actually do; the only staged part is that a release with a real memory leak
// gets deployed when a call starts (see SCENARIOS and startIncident() below) so that there is an incident to respond to.
import http from "node:http";
import { Worker } from "node:worker_threads";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const RELEASES = fileURLToPath(new URL("../releases/", import.meta.url));
const REPLICA = fileURLToPath(new URL("./replica.js", import.meta.url));

const num = (name, fallback) => Number(process.env[name] || fallback);
const ENV_COUNT = num("ENV_COUNT", 2);
const HEAP_MB = num("REPLICA_HEAP_MB", 24); // memory limit of one replica
const TRAFFIC_RPS = num("TRAFFIC_RPS", 8); // checkout requests per second while someone is working in the environment
const IDLE_RPS = num("IDLE_RPS", 0.5); // and while nobody is
const WINDOW_MS = num("METRICS_WINDOW_SECONDS", 20) * 1000;
const PROBE_MS = num("HEALTH_PROBE_SECONDS", 2) * 1000; // how often the router re-checks its replicas
const REQUEST_TIMEOUT_MS = 5000;
const ALERT_PERCENT = 2;
const ALERT_AFTER_MS = num("ALERT_AFTER_SECONDS", 5) * 1000; // above the threshold this long before the alert fires
const RESOLVE_AFTER_MS = 20_000;
const LEASE_MS = num("LEASE_MINUTES", 12) * 60_000;
const KEEP_MS = 5 * 60_000;

const GOOD = { "checkout-api": "v2.30.4", "payments-gateway": "v5.8.2" };
// The incidents that can be staged. Each is a real release with a real defect; the fix differs.
const SCENARIOS = {
  leak: { service: "checkout-api", version: "v2.31.0" }, // replicas run out of memory; roll back checkout-api
  gateway: { service: "payments-gateway", version: "v5.9.0" }, // checkout fails because its dependency hangs; roll back payments-gateway
};
const NESTED_TIMEOUT_MS = 3000; // how long one service waits for another
const REPLICAS = { "checkout-api": 3, "payments-gateway": 1 };
const MAX_REPLICAS = 5;

const releases = Object.fromEntries(readdirSync(RELEASES).map((service) => [service, readdirSync(join(RELEASES, service)).sort()]));
const releaseInfo = (service, version) => JSON.parse(readFileSync(join(RELEASES, service, version, "release.json"), "utf8"));

let replicaSeq = 0;
let incidentSeq = 2040;

class Replica {
  constructor(env, service, version) {
    this.env = env;
    this.service = service;
    this.version = version;
    this.name = `${service}-${(++replicaSeq).toString(36).padStart(3, "0")}`;
    this.state = "starting"; // starting | ready | dead
    this.routable = false; // the router's view, refreshed by its health probe
    this.retiring = false;
    this.startedAt = Date.now();
    this.heapUsed = 0;
    this.heapLimit = HEAP_MB * 1024 * 1024;
    this.cpu = 0;
    this.pending = new Map();
    this.reqSeq = 0;
    this.ready = new Promise((resolve) => (this.markReady = resolve));
    this.worker = new Worker(REPLICA, {
      workerData: { dir: join(RELEASES, service, version) },
      resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 4 },
    });
    this.worker.on("message", (m) => this.#onMessage(m));
    this.worker.on("error", (err) => (this.crash = err));
    this.worker.on("exit", (code) => this.#onExit(code));
  }

  #onMessage(m) {
    switch (m.type) {
      case "ready":
        this.state = "ready";
        this.routable = true;
        this.markReady(true);
        break;
      case "res": {
        const done = this.pending.get(m.id);
        this.pending.delete(m.id);
        done?.({ status: m.status, body: m.body, error: m.error });
        break;
      }
      case "call":
        this.env.route(m.service, m.path, m.body, NESTED_TIMEOUT_MS).then((r) => {
          if (this.state !== "dead") this.worker.postMessage({ type: "callres", id: m.id, status: r.status, body: r.body, error: r.error });
        });
        break;
      case "stats":
        Object.assign(this, { heapUsed: m.heapUsed, heapLimit: m.heapLimit, cpu: m.cpu });
        break;
      case "log":
        this.env.log(this.service, m.level, `${this.name}: ${m.message}`);
        break;
      default:
    }
  }

  #onExit(code) {
    this.state = "dead";
    this.markReady(false);
    for (const done of this.pending.values()) done({ status: 503, error: `${this.name} went away mid-request` });
    this.pending.clear();
    if (this.crash) this.env.log(this.service, "ERROR", `${this.name} crashed: ${this.crash.code || "error"}: ${this.crash.message}`);
    else if (!this.retiring) this.env.log(this.service, "ERROR", `${this.name} exited with code ${code}`);
    if (!this.retiring) this.env.services[this.service]?.replaceCrashed(this);
  }

  request(path, body, timeout = REQUEST_TIMEOUT_MS) {
    if (this.state === "dead") return Promise.resolve({ status: 503, error: `${this.name} is not responding` });
    return new Promise((resolve) => {
      const id = ++this.reqSeq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ status: 504, error: `${this.name} timed out` });
      }, timeout);
      this.pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.worker.postMessage({ type: "req", id, path, body });
    });
  }

  // Take it out of rotation, give in-flight requests a moment, then stop it.
  retire() {
    this.retiring = true;
    this.routable = false;
    if (this.state !== "dead") setTimeout(() => this.worker.terminate(), 300);
  }
}

class Service {
  constructor(env, name, version) {
    this.env = env;
    this.name = name;
    this.version = version;
    // The known-good release each environment starts from. It is the baseline, not a recent change.
    this.history = [{ version, at: Date.now(), by: "release automation", change: releaseInfo(name, version).change, baseline: true }];
    this.replicas = [];
    this.requests = []; // { t, status, ms }
    this.restarts = []; // timestamps of crash restarts
    this.rr = 0;
    this.generation = 0;
    this.rollout = null;
    for (let i = 0; i < REPLICAS[name]; i++) this.start(version);
  }

  start(version = this.version) {
    const replica = new Replica(this.env, this.name, version);
    this.replicas.push(replica);
    return replica;
  }

  live() {
    return this.replicas.filter((r) => r.state !== "dead" && !r.retiring);
  }

  replaceCrashed() {
    if (this.env.stopped) return;
    this.restarts.push(Date.now());
    setTimeout(() => !this.env.stopped && this.start(), 300);
  }

  // The router only learns that a replica died on its next probe; until then requests still go to it.
  probe() {
    this.replicas = this.replicas.filter((r) => r.state !== "dead");
  }

  record(status, ms) {
    const now = Date.now();
    this.requests.push({ t: now, status, ms });
    while (this.requests.length && this.requests[0].t < now - KEEP_MS) this.requests.shift();
  }

  /** Replace every replica, one at a time, with `version`. */
  async roll(version, { by, change, restart = false }) {
    const generation = ++this.generation;
    const from = this.version;
    this.version = version;
    if (!restart) this.history.push({ version, at: Date.now(), by, change });
    this.history = this.history.slice(-6);
    const old = this.live();
    this.rollout = { to: version, from, restart, startedAt: Date.now(), updated: 0, total: old.length, finishedAt: null };
    this.env.log(this.name, "INFO", restart ? `rolling restart started by ${by}` : `rollout ${from} -> ${version} started by ${by}`);
    for (const replica of old) {
      if (generation !== this.generation || this.env.stopped) return;
      if (replica.state !== "dead") {
        replica.retiring = true; // if it dies while its replacement starts, do not start a second one
        const fresh = this.start(version);
        await Promise.race([fresh.ready, sleep(8000)]);
        replica.retire();
      }
      this.rollout.updated++;
    }
    this.rollout.finishedAt = Date.now();
    this.env.log(this.name, "INFO", restart ? "rolling restart finished" : `rollout to ${version} finished`);
  }

  scale(count) {
    const live = this.live();
    for (let i = live.length; i < count; i++) this.start();
    for (const extra of live.slice(count)) extra.retire();
  }

  window(ms = WINDOW_MS) {
    const since = Date.now() - ms;
    const recent = this.requests.filter((r) => r.t >= since);
    const failed = recent.filter((r) => r.status >= 500).length;
    const sorted = recent.map((r) => r.ms).sort((a, b) => a - b);
    return {
      count: recent.length,
      errorRate: recent.length ? (failed / recent.length) * 100 : 0,
      p99: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] : 0,
      rps: recent.length / (ms / 1000),
    };
  }

  status() {
    const now = Date.now();
    const w = this.window();
    const live = this.live();
    const ready = live.filter((r) => r.state === "ready");
    const rate = +w.errorRate.toFixed(1);
    const rolling = this.rollout && !this.rollout.finishedAt;
    // "recovering" needs evidence: a recent change and an error rate that is actually falling.
    const before = this.window(WINDOW_MS * 2).errorRate * 2 - w.errorRate; // the window before this one
    const falling = this.rollout && now - this.rollout.startedAt < 90_000 && w.errorRate < before * 0.8;
    return {
      service: this.name,
      health: rate >= ALERT_PERCENT ? (falling ? "recovering" : "degraded") : "healthy",
      version: this.version,
      rollout: rolling ? `${this.rollout.updated} of ${this.rollout.total} replicas replaced` : null,
      replicas: live.length,
      replicas_ready: ready.length,
      replica_crashes_last_5_min: this.restarts.filter((t) => t >= now - KEEP_MS).length,
      error_rate_percent: rate,
      p99_latency_ms: Math.round(w.p99),
      requests_per_second: +w.rps.toFixed(1),
      cpu_percent: Math.round((ready.reduce((sum, r) => sum + r.cpu, 0) / (ready.length || 1)) * 100),
      memory_percent: Math.round(Math.max(0, ...ready.map((r) => (r.heapUsed / r.heapLimit) * 100))),
      memory_limit_mb_per_replica: HEAP_MB,
    };
  }

  deploys() {
    const now = Date.now();
    const current = this.history.at(-1);
    const previous = [...this.history].reverse().find((h) => h.version !== current.version);
    return {
      service: this.name,
      current: { version: current.version, deployed_seconds_ago: Math.round((now - current.at) / 1000), deployed_by: current.by, change: current.change, baseline: Boolean(current.baseline) },
      previous_version: previous?.version ?? null,
      rollback_available: Boolean(previous),
      available_releases: releases[this.name],
    };
  }

  stop() {
    this.generation++;
    for (const r of this.replicas) r.retire();
  }
}

class Environment {
  constructor(id) {
    this.id = id;
    this.lease = null; // { holder, until }
    this.stopped = false;
    this.paused = true; // no customer traffic until the services are up
    this.services = {};
    this.logs = [];
    this.alert = { state: "ok" };
    this.inflight = 0;
    this.owed = 0;
    this.timers = [setInterval(() => this.#probe(), PROBE_MS), setInterval(() => this.#watch(), 1000), setInterval(() => this.#traffic(), 50)];
    this.clean = this.reset();
  }

  // A clean slate: every service on its known-good release, no trace of the previous incident.
  async reset() {
    this.paused = true;
    for (const svc of Object.values(this.services)) svc.stop();
    this.logs = []; // { t, service, level, message }
    this.alert = { state: "ok", id: null, since: null, breachedAt: null, clearedAt: null, resolvedAt: null };
    this.incidentStartedAt = null;
    this.services = Object.fromEntries(Object.entries(GOOD).map(([name, version]) => [name, new Service(this, name, version)]));
    await Promise.all(Object.values(this.services).flatMap((s) => s.replicas.map((r) => r.ready)));
    this.paused = false;
  }

  log(service, level, message) {
    const now = Date.now();
    this.logs.push({ t: now, service, level, message });
    while (this.logs.length && (this.logs[0].t < now - KEEP_MS || this.logs.length > 20_000)) this.logs.shift();
  }

  async route(service, path, body, timeout) {
    const svc = this.services[service];
    if (!svc) return { status: 404, error: `unknown service ${service}` };
    const started = performance.now();
    const targets = svc.replicas.filter((r) => r.routable);
    const result = targets.length ? await targets[svc.rr++ % targets.length].request(path, body, timeout) : { status: 503, error: "no healthy upstream" };
    svc.record(result.status, performance.now() - started);
    if (result.status >= 500) this.log(service, "ERROR", `HTTP ${result.status} on POST ${path}: ${result.error}`);
    return result;
  }

  #probe() {
    for (const svc of Object.values(this.services)) svc.probe();
  }

  // The alert rule: checkout error rate above the threshold for a while.
  #watch() {
    const now = Date.now();
    if (!this.services["checkout-api"]) return;
    const w = this.services["checkout-api"].window();
    const a = this.alert;
    const breaching = w.count >= 20 && w.errorRate >= ALERT_PERCENT;
    if (breaching) {
      a.clearedAt = null;
      a.breachedAt ??= now;
      if (a.state !== "firing" && now - a.breachedAt >= ALERT_AFTER_MS) Object.assign(a, { state: "firing", id: `INC-${++incidentSeq}`, since: a.breachedAt, resolvedAt: null });
    } else {
      a.breachedAt = null;
      a.clearedAt ??= now;
      if (a.state === "firing" && now - a.clearedAt >= RESOLVE_AFTER_MS) Object.assign(a, { state: "resolved", resolvedAt: now });
    }
    if (this.lease && now > this.lease.until) this.release();
  }

  // Customers checking out. Real HTTP requests against this server's own listener.
  #traffic() {
    if (!this.port || this.paused) return;
    this.owed = Math.min(5, this.owed + (this.lease ? TRAFFIC_RPS : IDLE_RPS) * 0.05);
    while (this.owed >= 1 && this.inflight < 100) {
      this.owed--;
      this.inflight++;
      const body = JSON.stringify({ cartId: randomUUID(), customerId: `cust-${Math.floor(Math.random() * 5000)}`, amount: 5 + Math.round(Math.random() * 200) });
      fetch(`http://127.0.0.1:${this.port}/env/${this.id}/checkout-api/checkout/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body })
        .then((r) => r.arrayBuffer())
        .catch(() => {})
        .finally(() => this.inflight--);
    }
  }

  /** Stage the incident: ship a release with a real defect. Everything that follows is real. */
  startIncident(scenario) {
    if (this.incidentStartedAt) return;
    this.scenario = SCENARIOS[scenario] ? scenario : Object.keys(SCENARIOS)[Math.floor(Math.random() * Object.keys(SCENARIOS).length)];
    const { service, version } = SCENARIOS[this.scenario];
    const info = releaseInfo(service, version);
    this.incidentStartedAt = Date.now();
    this.services[service].roll(version, { by: info.author, change: info.change });
  }

  release() {
    this.lease = null;
    this.clean = this.reset();
  }

  logsFor(service, query) {
    const since = Date.now() - KEEP_MS;
    const groups = new Map();
    for (const l of this.logs) {
      if (l.service !== service || l.t < since) continue;
      // Group lines that differ only in replica name or numbers.
      const key = `${l.level}|${l.message.replace(new RegExp(`${service}-[a-z0-9]{3}`, "g"), "<replica>").replace(/(?<![v.\d])\d+(?![.\d])/g, "N")}`;
      const g = groups.get(key) || { count_last_5_min: 0, level: l.level, message: l.message };
      g.count_last_5_min++;
      g.message = l.message; // keep the latest example
      groups.set(key, g);
    }
    const rank = { ERROR: 0, WARN: 1, INFO: 2 };
    let top = [...groups.values()].sort((a, b) => rank[a.level] - rank[b.level] || b.count_last_5_min - a.count_last_5_min);
    if (query) {
      const q = query.toLowerCase();
      top = top.filter((g) => g.message.toLowerCase().includes(q) || g.level.toLowerCase() === q);
      if (!top.length) return { service, query, matches: 0, note: "No log lines matched that query in the last five minutes." };
    }
    return { service, window: "last 5 minutes", top_groups: top.slice(0, 6) };
  }

  summary() {
    const now = Date.now();
    const a = this.alert;
    return {
      env: this.id,
      incident_staged_seconds_ago: this.incidentStartedAt ? Math.round((now - this.incidentStartedAt) / 1000) : null,
      alert: {
        state: a.state,
        incident_id: a.id,
        rule: `checkout-api error rate above ${ALERT_PERCENT} percent`,
        firing_for_seconds: a.since ? Math.round(((a.resolvedAt || now) - a.since) / 1000) : null,
        resolved_seconds_ago: a.resolvedAt ? Math.round((now - a.resolvedAt) / 1000) : null,
      },
      services: Object.values(this.services).map((s) => s.status()),
      deploys: Object.fromEntries(Object.values(this.services).map((s) => [s.name, s.deploys()])),
    };
  }

  stop() {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    for (const svc of Object.values(this.services)) svc.stop();
  }
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

/** Start the environments and the HTTP listener. Returns { port, stop }. */
export async function start({ port = num("PORT", 8090), token = process.env.OPS_TOKEN || "", host = "::" } = {}) {
  const envs = new Map();
  for (let i = 1; i <= ENV_COUNT; i++) envs.set(`env-${i}`, new Environment(`env-${i}`));

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, "http://x");
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (url.pathname === "/health") return send(200, { ok: true, cpu_seconds: +((process.cpuUsage().user + process.cpuUsage().system) / 1e6).toFixed(1), rss_mb: Math.round(process.memoryUsage().rss / 1048576), environments: [...envs.values()].map((e) => ({ env: e.id, alert: e.alert.state, leased: Boolean(e.lease) })) });

      // Customer traffic: POST /env/:id/:service/<path>
      if (parts[0] === "env" && envs.has(parts[1]) && releases[parts[2]] && parts.length > 3 && req.method === "POST") {
        const result = await envs.get(parts[1]).route(parts[2], "/" + parts.slice(3).join("/"), await readJson(req));
        return send(result.status, result.body ?? { error: result.error });
      }

      // Everything below is the operations API.
      if (token && req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });

      if (url.pathname === "/ops/leases" && req.method === "POST") {
        const { holder = "unknown", minutes, incident = true, scenario } = await readJson(req);
        const env = [...envs.values()].find((e) => !e.lease);
        if (!env) return send(409, { error: "every environment is in use" });
        env.lease = { holder, until: Date.now() + (minutes ? minutes * 60_000 : LEASE_MS) };
        await env.clean;
        if (incident) env.startIncident(scenario);
        console.log(`[target] ${env.id} leased by ${holder}; scenario ${env.scenario ?? "none"}`);
        return send(200, env.summary());
      }

      const env = envs.get(parts[1]);
      if (parts[0] !== "ops" || !env) return send(404, { error: "not found" });
      if (parts.length === 2 && req.method === "GET") return send(200, env.summary());
      if (parts[2] === "lease" && req.method === "DELETE") {
        // Only the holder may give an environment back, so a late release cannot wipe someone else's call.
        const holder = url.searchParams.get("holder");
        if (!env.lease || (holder && env.lease.holder !== holder)) return send(409, { error: "not the lease holder" });
        env.release();
        return send(200, { released: true });
      }
      const svc = env.services[parts[3]];
      if (parts[2] !== "services" || !svc) return send(404, { error: `unknown service; known services: ${Object.keys(env.services).join(", ")}` });
      const action = parts[4];
      if (req.method === "GET" && !action) return send(200, svc.status());
      if (req.method === "GET" && action === "deploys") return send(200, svc.deploys());
      if (req.method === "GET" && action === "logs") return send(200, env.logsFor(svc.name, url.searchParams.get("q") || ""));
      if (req.method !== "POST") return send(405, { error: "method not allowed" });
      const body = await readJson(req);
      const by = body.by || "operator";
      if (action === "rollback") {
        const { current, previous_version: to } = svc.deploys();
        if (!to) return send(409, { error: `${svc.name} has no earlier release to roll back to` });
        svc.roll(to, { by, change: `Rollback from ${current.version}` });
        return send(200, { started: true, service: svc.name, from: current.version, to, replicas: svc.live().length });
      }
      if (action === "restart") {
        svc.roll(svc.version, { by, restart: true });
        return send(200, { started: true, service: svc.name, version: svc.version, replicas: svc.live().length });
      }
      if (action === "scale") {
        const count = body.replicas;
        if (!Number.isInteger(count) || count < 1 || count > MAX_REPLICAS) return send(400, { error: `replicas must be a whole number from 1 to ${MAX_REPLICAS}` });
        const from = svc.live().length;
        svc.scale(count);
        env.log(svc.name, "INFO", `scaled from ${from} to ${count} replicas by ${by}`);
        return send(200, { done: true, service: svc.name, from, to: count });
      }
      return send(404, { error: "not found" });
    } catch (err) {
      console.error("[target] request failed:", err);
      send(500, { error: "internal error" });
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const actualPort = server.address().port;
  for (const env of envs.values()) env.port = actualPort;
  return {
    port: actualPort,
    envs,
    async stop() {
      for (const env of envs.values()) env.stop();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const running = await start();
  console.log(`[target] listening on :${running.port} with ${ENV_COUNT} environment(s)`);
}
