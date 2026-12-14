// What one call works with: a leased environment (real services, reached through the operations API)
// and the incident record for this call (acknowledgement, updates, pages, actions taken).
import { ops } from "./ops.js";

export const SERVICE_NAMES = ["checkout-api", "payments-gateway"];
const AFFECTED = "checkout-api";
const AGENT = "on-call voice agent";

export function createWorld(env, summary) {
  return {
    env,
    last: summary, // latest environment summary, kept for when a refresh fails
    incident: { acknowledgedBy: null, escalatedTo: null, updates: [] },
    actionLog: [],
  };
}

async function refresh(world) {
  const summary = await ops.summary(world.env);
  if (!summary.error) world.last = summary;
  return summary;
}

const ago = (seconds) => (seconds < 90 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`);

function incidentFrom(world, summary) {
  const { alert } = summary;
  const svc = summary.services.find((s) => s.service === AFFECTED);
  // Every release that went out recently, on any service: the usual suspects.
  const recentChanges = Object.values(summary.deploys)
    .filter((d) => !d.current.baseline)
    .map((d) => ({ service: d.service, version: d.current.version, deployed: `${ago(d.current.deployed_seconds_ago)} ago`, deployed_by: d.current.deployed_by, change: d.current.change }));
  const lastDeploy = recentChanges.length ? recentChanges : "No service has had a release recently.";
  if (alert.state === "ok") {
    return {
      open_incident: false,
      alert_state: "not firing",
      note: "No alert has fired yet. If a release was just deployed, problems may still be building up.",
      affected_service: AFFECTED,
      current_error_rate_percent: svc.error_rate_percent,
      alert_threshold_percent: 2,
      recent_changes: lastDeploy,
    };
  }
  return {
    open_incident: true,
    incident_id: alert.incident_id,
    severity: "SEV2",
    title: alert.rule,
    alert_state: alert.state, // firing | resolved
    status: world.incident.acknowledgedBy ? "acknowledged" : "open",
    open_for: ago(alert.firing_for_seconds),
    acknowledged_by: world.incident.acknowledgedBy,
    escalated_to: world.incident.escalatedTo,
    affected_service: AFFECTED,
    customer_impact:
      svc.error_rate_percent >= 2 ? `About ${Math.round(svc.error_rate_percent)} percent of checkout attempts are failing.` : "Checkout is succeeding normally again.",
    current_error_rate_percent: svc.error_rate_percent,
    alert_threshold_percent: 2,
    recent_changes: lastDeploy,
  };
}

// ---------- Read-only tools ----------

export async function getIncidentSummary(world) {
  const summary = await refresh(world);
  return summary.error ? summary : incidentFrom(world, summary);
}

export const getServiceStatus = (world, { service }) => ops.status(world.env, service);

export async function getRecentDeploys(world, { service }) {
  const d = await ops.deploys(world.env, service);
  if (d.error) return d;
  const { deployed_seconds_ago, baseline, ...current } = d.current;
  const deployed = baseline ? "long-running baseline release; not a recent change" : `${ago(deployed_seconds_ago)} ago`;
  return { service, current: { ...current, deployed }, previous_version: d.previous_version, rollback_available: d.rollback_available };
}

export const searchLogs = (world, { service, query }) => ops.logs(world.env, service, query);

// ---------- Incident record ----------

export function acknowledgeIncident(world, { engineer }, now = Date.now()) {
  const inc = world.incident;
  if (inc.acknowledgedBy) return { already_acknowledged_by: inc.acknowledgedBy };
  inc.acknowledgedBy = engineer || "on-call engineer";
  world.actionLog.push({ at: now, action: "acknowledge", by: inc.acknowledgedBy });
  return { acknowledged: true, paging_stopped: true };
}

export function postStatusUpdate(world, { message }, now = Date.now()) {
  world.incident.updates.push({ at: now, message });
  world.actionLog.push({ at: now, action: "status_update", message });
  return { posted: true, channel: "#incidents" };
}

export function escalate(world, { to, reason }, now = Date.now()) {
  const people = {
    secondary: "Sam Rivera (secondary on-call)",
    manager: "Elena Petrova (engineering manager)",
    payments: "the payments team on-call",
  };
  const who = people[to];
  if (!who) return { error: `Cannot escalate to "${to}". Options: ${Object.keys(people).join(", ")}.` };
  world.incident.escalatedTo = who;
  world.actionLog.push({ at: now, action: "escalate", to: who, reason });
  return { paged: who, reason };
}

// ---------- Actions that change production ----------
// prepare() checks the request against the live environment and words it; execute() runs only after
// the caller has confirmed.

const SETTLE = "Replicas are replaced one at a time, which takes a few seconds. The error rate is an average over the last twenty seconds, so it needs about half a minute to settle.";

export const GUARDED_ACTIONS = {
  rollback: {
    async prepare(world, { service }) {
      const d = await ops.deploys(world.env, service);
      if (d.error) return d;
      if (!d.previous_version) return { error: `${service} has no earlier release to roll back to.` };
      return { description: `Roll back ${service} from ${d.current.version} to ${d.previous_version}` };
    },
    async execute(world, { service }, now = Date.now()) {
      const r = await ops.rollback(world.env, service, AGENT);
      if (r.error) return { executed: false, error: r.error };
      world.actionLog.push({ at: now, action: "rollback", service, from: r.from, to: r.to });
      return { executed: true, service, rolling_out: r.to, note: `Rolling deploy started. ${SETTLE}` };
    },
  },
  restart: {
    async prepare(world, { service }) {
      const s = await ops.status(world.env, service);
      return s.error ? s : { description: `Restart all ${s.replicas} replicas of ${service}` };
    },
    async execute(world, { service }, now = Date.now()) {
      const r = await ops.restart(world.env, service, AGENT);
      if (r.error) return { executed: false, error: r.error };
      world.actionLog.push({ at: now, action: "restart", service });
      return { executed: true, service, note: `Rolling restart started on ${r.version}. ${SETTLE}` };
    },
  },
  scale: {
    async prepare(world, { service, replicas }) {
      if (!Number.isInteger(replicas) || replicas < 1 || replicas > 5) return { error: "Replica count must be a whole number from one to five." };
      const s = await ops.status(world.env, service);
      if (s.error) return s;
      if (s.replicas === replicas) return { error: `${service} already runs ${replicas} replicas.` };
      return { description: `Scale ${service} from ${s.replicas} to ${replicas} replicas` };
    },
    async execute(world, { service, replicas }, now = Date.now()) {
      const r = await ops.scale(world.env, service, replicas, AGENT);
      if (r.error) return { executed: false, error: r.error };
      world.actionLog.push({ at: now, action: "scale", service, from: r.from, to: r.to });
      return { executed: true, service, replicas: r.to };
    },
  },
};

/** State for the live dashboard. Falls back to the last good reading if the environment does not answer. */
export async function snapshot(world) {
  const fresh = await refresh(world);
  const summary = fresh.error ? world.last : fresh;
  return { incident: incidentFrom(world, summary), services: summary.services, actions: world.actionLog, stale: Boolean(fresh.error) };
}

/** What the secondary on-call hears when they pick up, before being connected to the caller. Plain text; the caller makes it speakable. */
export async function handoffBriefing(world, reason) {
  const { incident, services } = await snapshot(world);
  const svc = services.find((s) => s.service === AFFECTED);
  const changes = world.actionLog
    .filter((a) => ["rollback", "restart", "scale"].includes(a.action))
    .map((a) => (a.action === "rollback" ? `rolled back ${a.service} to ${a.to}` : a.action === "restart" ? `restarted ${a.service}` : `scaled ${a.service} to ${a.to} replicas`));
  const why = String(reason || "").replace(/[^\w .,'%-]/g, " ").slice(0, 160).trim();
  return [
    "Hi, this is the AI on-call assistant.",
    `The primary on-call asked me to bring you into ${incident.incident_id ? incident.incident_id : "an incident"} on ${AFFECTED}.`,
    `${AFFECTED} is on ${svc.version} with an error rate of about ${Math.round(svc.error_rate_percent)} percent, and it looks ${svc.health}.`,
    changes.length ? `So far they have ${changes.join(", and ")}.` : "Nothing has been changed yet.",
    why ? `The reason they gave: ${why}.` : "",
    "Connecting you to them now.",
  ]
    .filter(Boolean)
    .join(" ");
}

// One text message recapping the call. South Korean carriers deliver 140 bytes per segment and do not
// join longer messages, so this stays plain ASCII and is cut to fit one segment.
export async function callSummary(world) {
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
  const { incident, services } = await snapshot(world);
  const svc = services.find((s) => s.service === AFFECTED);
  const state = `${AFFECTED} ${svc.error_rate_percent}% errors (${svc.health})`;
  const head = `${incident.incident_id || "On-call"} call:`;
  // Production changes first, so they survive if the message has to be shortened.
  const rank = (t) => (/^(rolled|restarted|scaled)/.test(t) ? 0 : t === "acked" ? 1 : t.startsWith("paged") ? 2 : 3);
  const actions = [...new Set(done)].sort((a, b) => rank(a) - rank(b));
  let text = `${head} ${actions.length ? actions.join("; ") : "no changes made"}. Now ${state}.`;
  while (text.length > 140 && actions.length > 1) {
    actions.pop(); // drop the least important items until it fits
    text = `${head} ${actions.join("; ")}; more. Now ${state}.`;
  }
  return text.slice(0, 140);
}
