// Client for the operations API of the environment the agent works in (see target/).
// Set OPS_URL to reach a deployed one; without it, the same code is started inside this process.
const TOKEN = process.env.OPS_TOKEN || "";
let base = (process.env.OPS_URL || "").replace(/\/$/, "");

export async function startOps() {
  if (base) return base;
  const { start } = await import("../target/src/main.js");
  const local = await start({ port: Number(process.env.OPS_PORT || 0), token: TOKEN, host: "127.0.0.1" });
  base = `http://127.0.0.1:${local.port}`;
  return base;
}

async function call(method, path, body) {
  try {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4000),
    });
    const json = await res.json().catch(() => ({}));
    return res.ok ? json : { error: json.error || `The operations API answered ${res.status}.` };
  } catch (err) {
    console.error(`[ops] ${method} ${path} failed: ${err.message}`);
    return { error: "The operations API did not respond.", unreachable: true };
  }
}

const svc = (env, service) => `/ops/${env}/services/${encodeURIComponent(service)}`;

export const ops = {
  health: () => call("GET", "/health"),
  lease: (holder, { minutes, incident = true, scenario } = {}) => call("POST", "/ops/leases", { holder, minutes, incident, scenario }),
  release: (env, holder = "") => call("DELETE", `/ops/${env}/lease?holder=${encodeURIComponent(holder)}`),
  summary: (env) => call("GET", `/ops/${env}`),
  status: (env, service) => call("GET", svc(env, service)),
  deploys: (env, service) => call("GET", `${svc(env, service)}/deploys`),
  logs: (env, service, query) => call("GET", `${svc(env, service)}/logs?q=${encodeURIComponent(query || "")}`),
  rollback: (env, service, by) => call("POST", `${svc(env, service)}/rollback`, { by }),
  restart: (env, service, by) => call("POST", `${svc(env, service)}/restart`, { by }),
  scale: (env, service, replicas, by) => call("POST", `${svc(env, service)}/scale`, { replicas, by }),
};
