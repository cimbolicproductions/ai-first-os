"use strict";

const { spawn } = require("node:child_process");
const { createStore } = require("./store.cjs");
const { createDispatchQueue, HEARTBEAT_MS } = require("./dispatcher-store.cjs");
const { matchesWorkerConfig } = require("./dispatcher.cjs");
const { createPreflight } = require("./preflight.cjs");
const { loadProfile, loadDispatcherProjects, withDispatcherProjects } = require("./profile.cjs");
const { runHarness } = require("./harnesses.cjs");
const { underTest } = require("../harness-registry.cjs");
const { STARTUP_TIMEOUT_MS, classifyRunError, externalActionReported } = require("./run-reliability.cjs");

function launchDispatchWorker(dbPath, runId, profileDir) {
  if (underTest()) throw new Error("Real dispatcher workers are disabled during tests.");
  // The worker owns its receipts and can finish even if the daemon restarts.
  const child = spawn(process.execPath, [__filename, dbPath, runId, profileDir], {
    detached: true, windowsHide: true, stdio: "ignore",
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(child.pid); });
  });
}

async function runLocalDispatch({ queue, runId, pid = process.pid, runner = runHarness, isBlocked = () => false, preflight }) {
  const job = queue.beginLocal(runId, pid);
  if (!job) return;
  const claim = queue.getClaim(runId);
  const checkpoint = JSON.parse(claim.checkpoint_json);
  const previous = claim.previous_run_id && JSON.parse(queue.getClaim(claim.previous_run_id).result_json);
  const { worker } = JSON.parse(job.payload_json);
  const { task } = checkpoint;
  const heartbeat = setInterval(() => {
    try { queue.heartbeat(runId); } catch (error) {
      // A missed renewal cannot free a claim while either process is still alive.
      if (error.errcode !== 5 && error.errcode !== 6) throw error;
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let started = false;
  async function fail(failure, details) {
    if (failure.kind === "auth_expired") await preflight?.blockAuth({ provider: worker.provider, taskId: task.id });
    queue.fail(runId, failure, details);
  }
  try {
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
      startupTimeoutMs: STARTUP_TIMEOUT_MS,
      prompt: [
        "Return your result for this Agent Tasks assignment. Work in read-only mode.",
        "Leave the task board as received. Report any release, deploy, publish, submit, send, or other external action for owner review.",
        `Task ${task.id}: ${task.title}`,
        task.project ? `Project: ${task.project}` : "",
        worker.provider === "codex" ? `Project workspace: ${worker.cwd}` : "",
        task.specFile ? `Spec file: ${task.specFile}` : "",
        task.specText ? `Spec text:\n${task.specText}` : "",
        task.acceptanceCriteria ? `Acceptance criteria:\n${task.acceptanceCriteria}` : "",
        task.resultRecipient ? `Result recipient: ${task.resultRecipient}` : "",
        task.notes ? `Latest board context:\n${task.notes}` : "",
        previous ? `Resume the saved read-only review checkpoint. Previous attempt failed: ${previous.reason}` : "",
        previous?.text ? `Partial output from the previous attempt (reference only):\n${previous.text.slice(-8000)}` : "",
      ].filter(Boolean).join("\n\n"),
      onExternalAction: () => queue.recordExternalAction(runId),
      onSpawn(harnessPid) {
        confirmHandoff();
        if (!queue.recordStart(runId, harnessPid)) throw new Error("The dispatcher reservation is no longer valid.");
        started = true;
      },
    });
    if (!started) {
      return await fail({ kind: "worker_unavailable", reason: "The worker exited before accepting the task prompt." });
    }
    const text = String(result.stdout || "").slice(0, 64 * 1024);
    const ok = result.ok === true && result.exitCode === 0 && Boolean(text.trim());
    const externalAction = externalActionReported({ ...result, ok });
    if (ok && !externalAction) {
      queue.finish(runId, { ok: true, text });
    } else {
      await fail({
        kind: result.failure?.kind || (result.ok ? "no_output" : "error"),
        reason: result.failure?.reason || result.stderr?.trim() || text.trim()
          || (result.ok ? "The worker exited without producing a result." : `The worker exited with code ${result.exitCode}.`),
      }, { externalAction, text });
    }
  } catch (error) {
    if (!started && error.code === "WORKER_BLOCKED") queue.release(runId, "launching", "worker_blocked");
    else await fail(classifyRunError(error), {
      externalAction: externalActionReported(error), text: error.partialStdout,
      confirmedStopped: error.code !== "AGENT_STOP_UNCONFIRMED",
    });
  } finally {
    clearInterval(heartbeat);
  }
}

if (require.main === module && !underTest()) {
  const [, , dbPath, runId, profileDir] = process.argv;
  const store = createStore({ dbPath });
  runLocalDispatch({
    queue: createDispatchQueue(store.db), runId, preflight: createPreflight({ store }),
    isBlocked(boardId, task, worker) {
      if (store.getQueueState().paused || store.getQuota(worker.provider).status === "auth_expired") return true;
      const profile = withDispatcherProjects(loadProfile({ profileDir }), loadDispatcherProjects(profileDir));
      return profile.connectors.sheetsSync.boardId !== boardId || !matchesWorkerConfig(profile, task, worker);
    },
  }).finally(() => store.close()).catch(() => { process.exitCode = 1; });
}

module.exports = { runLocalDispatch, launchDispatchWorker };
