"use strict";

const { spawn } = require("node:child_process");
const os = require("node:os");
const { createStore } = require("./store.cjs");
const { createDispatchQueue } = require("./dispatcher-store.cjs");
const { matchesWorkerConfig } = require("./dispatcher.cjs");
const { loadProfile } = require("./profile.cjs");
const { runHarness } = require("./harnesses.cjs");
const { underTest } = require("../harness-registry.cjs");

function launchDispatchWorker(dbPath, runId, profileDir) {
  if (underTest()) throw new Error("Real dispatcher workers are disabled during tests.");
  // The worker owns its receipts and can finish even if the daemon restarts.
  const child = spawn(process.execPath, [__filename, dbPath, runId, profileDir], {
    detached: true, windowsHide: true, stdio: "ignore",
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function runLocalDispatch({ queue, runId, pid = process.pid, runner = runHarness, isBlocked = () => false }) {
  const job = queue.beginLocal(runId, pid);
  if (!job) return;
  let started = false;
  try {
    const { task, worker } = JSON.parse(job.payload_json);
    function confirmHandoff() {
      if (isBlocked(job.board_id, task, worker)) {
        throw Object.assign(new Error("The worker launch is blocked."), { code: "WORKER_BLOCKED" });
      }
    }
    confirmHandoff();
    const result = await runner({
      ...worker,
      mode: "read",
      blockConnectors: true,
      prompt: [
        "Return your result for this Agent Tasks assignment. Work in read-only mode.",
        "Leave the task board as received and report any actions that require owner approval.",
        `Task ${task.id}: ${task.title}`,
        task.project ? `Project: ${task.project}` : "",
        worker.provider === "codex" && worker.cwd !== os.tmpdir() ? `Project workspace: ${worker.cwd}` : "",
        task.notes ? `Latest board context:\n${task.notes}` : "",
      ].filter(Boolean).join("\n\n"),
      onSpawn() {
        confirmHandoff();
        if (!queue.recordStart(runId)) throw new Error("The dispatcher reservation is no longer valid.");
        started = true;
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
    else queue.release(runId, "launching", error.code === "WORKER_BLOCKED" ? "worker_blocked" : "worker_unavailable");
  }
}

if (require.main === module && !underTest()) {
  const [, , dbPath, runId, profileDir] = process.argv;
  const store = createStore({ dbPath });
  runLocalDispatch({
    queue: createDispatchQueue(store.db), runId,
    isBlocked(boardId, task, worker) {
      if (store.getQueueState().paused || store.getQuota(worker.provider).status === "auth_expired") return true;
      const profile = loadProfile({ profileDir });
      return profile.connectors.sheetsSync.boardId !== boardId || !matchesWorkerConfig(profile, task, worker);
    },
  }).finally(() => store.close()).catch(() => { process.exitCode = 1; });
}

module.exports = { runLocalDispatch, launchDispatchWorker };
