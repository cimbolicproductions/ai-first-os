"use strict";

const { spawn } = require("node:child_process");
const { createStore } = require("./store.cjs");
const { chicagoDay, createDispatchQueue } = require("./dispatcher-store.cjs");
const { runHarness } = require("./harnesses.cjs");
const { underTest } = require("../harness-registry.cjs");

function launchDispatchWorker(dbPath, runId) {
  if (underTest()) throw new Error("Real dispatcher workers are disabled during tests.");
  // The worker owns its receipts and can finish even if the daemon restarts.
  const child = spawn(process.execPath, [__filename, dbPath, runId], {
    detached: true, windowsHide: true, stdio: "ignore",
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function runLocalDispatch({ queue, runId, now = Date.now, pid = process.pid, runner = runHarness, isPaused = () => false }) {
  const job = queue.beginLocal(runId, pid, chicagoDay(now()));
  if (!job) return;
  let started = false;
  try {
    const { task, worker } = JSON.parse(job.payload_json);
    if (isPaused(worker.provider)) {
      queue.release(runId, "launching", "worker_blocked");
      return;
    }
    const result = await runner({
      ...worker,
      mode: "read",
      blockConnectors: true,
      prompt: [
        "Return your result for this Agent Tasks assignment. Work in read-only mode.",
        "Leave the task board as received and report any actions that require owner approval.",
        `Task ${task.id}: ${task.title}`,
        task.project ? `Project: ${task.project}` : "",
        task.notes ? `Latest board context:\n${task.notes}` : "",
      ].filter(Boolean).join("\n\n"),
      onSpawn() {
        started = true;
        queue.recordStart(runId);
      },
    });
    if (!started) {
      queue.release(runId, "launching", "worker_unavailable");
      return;
    }
    queue.finish(runId, {
      ok: result.ok === true && result.exitCode === 0,
      text: String(result.stdout || "").slice(0, 64 * 1024),
      ...(result.failure?.kind ? { failure: result.failure.kind } : {}),
    });
  } catch (error) {
    if (started) queue.finish(runId, { ok: false, failure: error.code || "worker_error" });
    else queue.release(runId, "launching", "worker_unavailable");
  }
}

if (require.main === module && !underTest()) {
  const [, , dbPath, runId] = process.argv;
  const store = createStore({ dbPath });
  runLocalDispatch({
    queue: createDispatchQueue(store.db), runId,
    isPaused: provider => store.getQueueState().paused || store.getQuota(provider).status === "auth_expired",
  }).finally(() => store.close()).catch(() => { process.exitCode = 1; });
}

module.exports = { runLocalDispatch, launchDispatchWorker };
