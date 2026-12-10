// One replica of a service: a worker thread with its own capped heap, running one release of the code.
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import v8 from "node:v8";
import { performance, PerformanceObserver } from "node:perf_hooks";

const post = (m) => parentPort.postMessage(m);
const calls = new Map();
let callSeq = 0;

const ctx = {
  // Call another service through the environment's router.
  call(service, path, body) {
    return new Promise((resolve) => {
      const id = ++callSeq;
      calls.set(id, resolve);
      post({ type: "call", id, service, path, body });
    });
  },
  log(level, message) {
    post({ type: "log", level, message });
  },
};

const { handle, warmUp } = await import(pathToFileURL(join(workerData.dir, "handler.js")).href);

parentPort.on("message", async (m) => {
  if (m.type === "req") {
    try {
      const r = await handle({ path: m.path, body: m.body }, ctx);
      post({ type: "res", id: m.id, status: r.status, body: r.body, error: r.error });
    } catch (err) {
      post({ type: "res", id: m.id, status: 500, error: String(err?.message || err) });
    }
  } else if (m.type === "callres") {
    calls.get(m.id)?.({ status: m.status, body: m.body, error: m.error });
    calls.delete(m.id);
  }
});

new PerformanceObserver((list) => {
  for (const e of list.getEntries()) if (e.duration >= 40) ctx.log("WARN", `GC pause of ${Math.round(e.duration)} ms`);
}).observe({ entryTypes: ["gc"] });

let last = performance.eventLoopUtilization();
setInterval(() => {
  const heap = v8.getHeapStatistics();
  const now = performance.eventLoopUtilization();
  const cpu = performance.eventLoopUtilization(now, last).utilization;
  last = now;
  post({ type: "stats", heapUsed: heap.used_heap_size, heapLimit: heap.heap_size_limit, cpu });
}, 1000);

await warmUp?.();
post({ type: "ready" });
