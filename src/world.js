// A simulated production environment with one live incident.
// Every call gets its own copy, so callers (and judges) can act freely.

const RECOVERY_SECONDS = 25;

export function createWorld(now = Date.now()) {
  const world = {
    createdAt: now,
    incident: {
      id: "INC-2041",
      severity: "SEV2",
      title: "checkout-api 5xx error rate above threshold",
      startedAt: now - 12 * 60_000,
      acknowledgedBy: null,
      escalatedTo: null,
      status: "open",
      updates: [],
    },
    services: {
      "checkout-api": {
        version: "v2.31.0",
        previousVersion: "v2.30.4",
        replicas: 6,
        deployedAt: now - 14 * 60_000,
        deployedBy: "Priya Nair",
        change: "Switch payment-token cache from Redis to in-process LRU",
        fixedAt: null,
        restartedAt: null,
      },
      "payments-gateway": {
        version: "v5.8.2",
        previousVersion: "v5.8.1",
        replicas: 4,
        deployedAt: now - 3 * 24 * 3600_000,
        deployedBy: "Marcus Lee",
        change: "Dependency bumps",
        fixedAt: null,
        restartedAt: null,
      },
      "inventory-service": {
        version: "v1.12.0",
        previousVersion: "v1.11.9",
        replicas: 3,
        deployedAt: now - 26 * 3600_000,
        deployedBy: "Dana Okafor",
        change: "Add warehouse region filter",
        fixedAt: null,
        restartedAt: null,
      },
    },
    actionLog: [],
  };
  return world;
}

export const SERVICE_NAMES = ["checkout-api", "payments-gateway", "inventory-service"];

function minutesAgo(ts, now) {
  return Math.max(0, Math.round((now - ts) / 60_000));
}

// 0 = fully broken, 1 = fully recovered.
function recovery(svc, now) {
  if (!svc.fixedAt) return 0;
  return Math.min(1, (now - svc.fixedAt) / (RECOVERY_SECONDS * 1000));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function metricsFor(world, name, now) {
  const svc = world.services[name];
  if (name === "checkout-api") {
    const r = recovery(svc, now);
    // A restart alone gives a short dip, then the bug comes back.
    const sinceRestart = svc.restartedAt ? (now - svc.restartedAt) / 1000 : null;
    const restartRelief = sinceRestart !== null && sinceRestart < 40 && !svc.fixedAt ? 0.5 : 0;
    const broken = 1 - Math.max(r, restartRelief);
    const loadFactor = 6 / svc.replicas;
    return {
      error_rate_percent: +lerp(0.3, 18.4, broken).toFixed(1),
      p99_latency_ms: Math.round(lerp(240, 4200, broken) * Math.min(1.2, Math.max(0.7, loadFactor))),
      requests_per_second: Math.round(lerp(1180, 760, broken)),
      cpu_percent: Math.round(lerp(41, 58, broken) * loadFactor),
      memory_percent: Math.round(lerp(52, 93, broken)),
    };
  }
  if (name === "payments-gateway") {
    return { error_rate_percent: 0.2, p99_latency_ms: 310, requests_per_second: 420, cpu_percent: 37, memory_percent: 48 };
  }
  return { error_rate_percent: 0.1, p99_latency_ms: 95, requests_per_second: 610, cpu_percent: 22, memory_percent: 40 };
}

function healthOf(m) {
  if (m.error_rate_percent >= 5) return "degraded";
  if (m.error_rate_percent >= 2) return "recovering";
  return "healthy";
}

function requireService(world, name) {
  if (!world.services[name]) {
    return { error: `Unknown service "${name}". Known services: ${SERVICE_NAMES.join(", ")}.` };
  }
  return null;
}

// ---------- Read-only tools ----------

export function getIncidentSummary(world, now = Date.now()) {
  const inc = world.incident;
  const m = metricsFor(world, "checkout-api", now);
  const svc = world.services["checkout-api"];
  return {
    incident_id: inc.id,
    severity: inc.severity,
    title: inc.title,
    status: inc.status,
    open_for_minutes: minutesAgo(inc.startedAt, now),
    acknowledged_by: inc.acknowledgedBy,
    escalated_to: inc.escalatedTo,
    affected_service: "checkout-api",
    customer_impact: m.error_rate_percent >= 2
      ? `About ${Math.round(m.error_rate_percent)} percent of checkout attempts are failing.`
      : "Checkout is succeeding normally again.",
    current_error_rate_percent: m.error_rate_percent,
    alert_threshold_percent: 2,
    last_deploy: `${svc.version} deployed ${minutesAgo(svc.deployedAt, now)} minutes ago by ${svc.deployedBy}`,
  };
}

export function getServiceStatus(world, { service }, now = Date.now()) {
  const err = requireService(world, service);
  if (err) return err;
  const svc = world.services[service];
  const m = metricsFor(world, service, now);
  return {
    service,
    health: healthOf(m),
    version: svc.version,
    replicas: svc.replicas,
    ...m,
  };
}

export function getRecentDeploys(world, { service }, now = Date.now()) {
  const err = requireService(world, service);
  if (err) return err;
  const svc = world.services[service];
  return {
    service,
    current: {
      version: svc.version,
      deployed_minutes_ago: minutesAgo(svc.deployedAt, now),
      deployed_by: svc.deployedBy,
      change: svc.change,
    },
    previous_version: svc.previousVersion,
    rollback_available: svc.version !== svc.previousVersion,
  };
}

export function searchLogs(world, { service, query }, now = Date.now()) {
  const err = requireService(world, service);
  if (err) return err;
  const m = metricsFor(world, service, now);
  let groups;
  if (service === "checkout-api" && m.error_rate_percent >= 2) {
    groups = [
      { count_last_5_min: 1840, level: "ERROR", message: "OutOfMemoryError: Java heap space in PaymentTokenCache.put" },
      { count_last_5_min: 1211, level: "ERROR", message: "HTTP 503 from POST /checkout/confirm: upstream pod restarting" },
      { count_last_5_min: 96, level: "WARN", message: "GC pause exceeded two seconds" },
    ];
  } else if (service === "checkout-api") {
    groups = [{ count_last_5_min: 4, level: "WARN", message: "Slow query on orders table" }];
  } else {
    groups = [{ count_last_5_min: 2, level: "WARN", message: "Retrying idempotent request" }];
  }
  if (query) {
    const q = query.toLowerCase();
    const filtered = groups.filter((g) => g.message.toLowerCase().includes(q) || g.level.toLowerCase() === q);
    if (filtered.length) groups = filtered;
    else return { service, query, matches: 0, note: "No log lines matched that query in the last five minutes." };
  }
  return { service, window: "last 5 minutes", top_groups: groups };
}

// ---------- Actions that change state ----------

export function acknowledgeIncident(world, { engineer }, now = Date.now()) {
  const inc = world.incident;
  if (inc.acknowledgedBy) return { already_acknowledged_by: inc.acknowledgedBy };
  inc.acknowledgedBy = engineer || "on-call engineer";
  inc.status = "acknowledged";
  world.actionLog.push({ at: now, action: "acknowledge", by: inc.acknowledgedBy });
  return { acknowledged: true, incident_id: inc.id, paging_stopped: true };
}

export function postStatusUpdate(world, { message }, now = Date.now()) {
  world.incident.updates.push({ at: now, message });
  world.actionLog.push({ at: now, action: "status_update", message });
  return { posted: true, channel: "#incident-2041" };
}

export function escalate(world, { to, reason }, now = Date.now()) {
  const people = {
    secondary: "Sam Rivera (secondary on-call)",
    manager: "Elena Petrova (engineering manager)",
    database: "the database on-call",
  };
  const who = people[to];
  if (!who) return { error: `Cannot escalate to "${to}". Options: ${Object.keys(people).join(", ")}.` };
  world.incident.escalatedTo = who;
  world.actionLog.push({ at: now, action: "escalate", to: who, reason });
  return { paged: who, reason };
}

// Guarded actions: described here, executed only after the caller confirms.
export const GUARDED_ACTIONS = {
  rollback: {
    describe(world, { service }) {
      const svc = world.services[service];
      return `Roll back ${service} from ${svc.version} to ${svc.previousVersion}`;
    },
    validate(world, { service }) {
      const err = requireService(world, service);
      if (err) return err;
      const svc = world.services[service];
      if (svc.version === svc.previousVersion) return { error: `${service} is already on ${svc.version}; nothing to roll back to.` };
      return null;
    },
    execute(world, { service }, now) {
      const svc = world.services[service];
      const from = svc.version;
      svc.version = svc.previousVersion;
      svc.deployedAt = now;
      svc.deployedBy = "on-call voice agent";
      svc.change = `Rollback from ${from}`;
      if (service === "checkout-api") svc.fixedAt = now;
      world.actionLog.push({ at: now, action: "rollback", service, from, to: svc.version });
      return {
        executed: true,
        service,
        now_running: svc.version,
        note: "Rollout started. Pods are being replaced; metrics should settle within about thirty seconds.",
      };
    },
  },
  restart: {
    describe(_world, { service }) {
      return `Restart all pods of ${service}`;
    },
    validate(world, { service }) {
      return requireService(world, service);
    },
    execute(world, { service }, now) {
      world.services[service].restartedAt = now;
      world.actionLog.push({ at: now, action: "restart", service });
      return { executed: true, service, note: "Rolling restart started." };
    },
  },
  scale: {
    describe(world, { service, replicas }) {
      return `Scale ${service} from ${world.services[service].replicas} to ${replicas} replicas`;
    },
    validate(world, { service, replicas }) {
      const err = requireService(world, service);
      if (err) return err;
      if (!Number.isInteger(replicas) || replicas < 1 || replicas > 20) {
        return { error: "Replica count must be a whole number between one and twenty." };
      }
      return null;
    },
    execute(world, { service, replicas }, now) {
      const svc = world.services[service];
      const from = svc.replicas;
      svc.replicas = replicas;
      world.actionLog.push({ at: now, action: "scale", service, from, to: replicas });
      return { executed: true, service, replicas };
    },
  },
};

export function snapshot(world, now = Date.now()) {
  return {
    incident: getIncidentSummary(world, now),
    services: SERVICE_NAMES.map((s) => getServiceStatus(world, { service: s }, now)),
    actions: world.actionLog,
  };
}

// One text message recapping the call. South Korean carriers deliver 140 bytes per segment and do not
// join longer messages, so this stays plain ASCII and is cut to fit one segment.
export function callSummary(world, now = Date.now()) {
  const done = world.actionLog.map((a) => {
    switch (a.action) {
      case "rollback":
        return `rolled back ${a.service} ${a.from}->${a.to}`;
      case "restart":
        return `restarted ${a.service}`;
      case "scale":
        return `scaled ${a.service} ${a.from}->${a.to}`;
      case "acknowledge":
        return "acked";
      case "status_update":
        return "update posted";
      case "escalate":
        return `paged ${a.to}`;
      default:
        return a.action;
    }
  });
  const service = "checkout-api"; // the service this incident is about
  const svc = getServiceStatus(world, { service }, now);
  const state = `${service} ${svc.error_rate_percent}% errors (${svc.health})`;
  const head = `${world.incident.id} call:`;
  // Production changes first, so they survive if the message has to be shortened.
  const rank = (t) => (/^(rolled|restarted|scaled)/.test(t) ? 0 : t === "acked" ? 1 : t.startsWith("paged") ? 2 : 3);
  const actions = [...new Set(done)].sort((a, b) => rank(a) - rank(b));
  let text = `${head} ${actions.length ? actions.join("; ") : "no changes made"}. Now ${state}.`;
  while (text.length > 140 && actions.length > 1) {
    actions.pop(); // drop the least important (latest minor) items until it fits
    text = `${head} ${actions.join("; ")}; more. Now ${state}.`;
  }
  return text.slice(0, 140);
}
