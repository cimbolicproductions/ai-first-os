"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const run = promisify(execFile);
const CAPACITY = 5;
const WINDOWS_CLOCK_TOLERANCE_MS = 50;
const MAX_RECEIPTS = 128;
const RECEIPT_TTL_MS = 15 * 60 * 1000;
const WAKE_NAME = /^\d{8}T\d{9}Z-(P[1-9]\d{0,3})\.wake$/;
const AGENTS = Object.freeze(["Claude", "Codex", "Gemini", "Juno"]);
const WINDOWS_LANES = Object.freeze(["Claude", "Codex"]);
const TASK_ID = /^P[1-9]\d{0,3}$/;
const REQUEST_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function wakeError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function optionalStat(file) {
  try { return fs.lstatSync(file); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function processExists(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

function readWakeModels(config) {
  if (!config.watcherConfigPath) return [];
  try {
    const stat = fs.statSync(config.watcherConfigPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return [];
    const watcher = JSON.parse(fs.readFileSync(config.watcherConfigPath, "utf8"));
    const matches = key => typeof watcher[key] === "string"
      && path.normalize(watcher[key]).toLowerCase() === path.normalize(config[key]).toLowerCase();
    if (!matches("queueDir") || !matches("stateDir")) return [];
    const models = watcher.policy?.workerModels;
    return WINDOWS_LANES.flatMap(agent => {
      const modelId = models?.[agent]?.model;
      const effort = models?.[agent]?.[agent === "Codex" ? "reasoningEffort" : "effort"];
      if (typeof modelId !== "string" || !/^[a-z0-9._-]{1,128}$/i.test(modelId)
          || !["low", "medium", "high", "xhigh", "max", "ultra"].includes(effort)) return [];
      return [{ agent, modelId, effort }];
    });
  } catch (error) {
    console.error("Could not read the wake model settings:", error.code || error.name);
    return [];
  }
}

function controllerEvents(logPath) {
  let file;
  try { file = fs.openSync(logPath, "r"); } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  try {
    const size = fs.fstatSync(file).size;
    const tail = Buffer.alloc(Math.min(size, 64 * 1024));
    const count = fs.readSync(file, tail, 0, tail.length, size - tail.length);
    const events = {};
    for (const line of tail.toString("utf8", 0, count).split(/\r?\n/)) {
      const at = Date.parse(line.slice(0, 24));
      if (!Number.isFinite(at)) continue;
      const message = line.slice(25);
      if (message.startsWith("P86 controller started;") || /^P[1-9]\d{0,3}: /.test(message)) events.readyAt = at;
      if (message.startsWith("CONTROLLER STOPPED:")) events.failure = { at, message: message.slice(20, 400).trim() };
    }
    return events;
  } finally {
    fs.closeSync(file);
  }
}

async function startScheduledWatcher(taskName) {
  const scheduler = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "schtasks.exe");
  await run(scheduler, ["/Run", "/TN", taskName], { windowsHide: true, timeout: 10000 });
}

function createBoardWakeBridge(config, {
  platform = process.platform,
  startWatcher = startScheduledWatcher,
  isProcessAlive = processExists,
  now = Date.now,
  wait = delay,
  pollMs = 750,
  timeoutMs = 95000,
  beforeWake = null,
} = {}) {
  if (platform !== "win32" || !config) return null;
  const { queueDir, stateDir, logPath, taskName } = config;
  if (![queueDir, stateDir, logPath].every(value => typeof value === "string" && path.isAbsolute(value))
      || (config.watcherConfigPath && (typeof config.watcherConfigPath !== "string" || !path.isAbsolute(config.watcherConfigPath)))
      || typeof taskName !== "string" || !taskName.trim() || /^[/-]/.test(taskName)) {
    throw wakeError("WAKE_BRIDGE_CONFIG", "Set the Windows queue, state and log paths and the existing watcher task name.");
  }

  const stopFile = path.join(stateDir, "stop.request");
  const pidFile = path.join(stateDir, "watcher.pid.json");
  const receipts = new Map();
  let resuming = null;

  function readQueue() {
    return fs.readdirSync(queueDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.wake$/i.test(entry.name))
      .map(entry => entry.name).sort();
  }

  function readController() {
    let value;
    try {
      value = fs.readFileSync(pidFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    // The watcher creates its lock before writing its JSON.
    if (!value) return { at: now() };
    const { pid } = JSON.parse(value);
    if (!Number.isInteger(pid) || pid < 1) throw wakeError("WAKE_BAD_LOCK", "The watcher lock is invalid.");
    const stat = optionalStat(pidFile);
    return stat && isProcessAlive(pid) ? { at: stat.mtimeMs } : null;
  }

  function getStatus() {
    const files = readQueue();
    const controller = readController();
    const { readyAt, failure } = controllerEvents(logPath);
    const stopping = Boolean(optionalStat(stopFile));
    const failed = failure && failure.at >= (readyAt ?? -Infinity) && (!controller || failure.at >= controller.at);
    const ready = controller && readyAt >= controller.at - WINDOWS_CLOCK_TOLERANCE_MS && !failed;
    return {
      state: stopping || !controller ? "paused" : ready ? "running" : "starting",
      waiting: files.length,
      capacity: CAPACITY,
      rowIds: files.flatMap(file => WAKE_NAME.exec(file)?.[1] || []),
      agents: WINDOWS_LANES,
      models: readWakeModels(config),
      lastError: failed ? failure.message : null,
    };
  }

  async function resumeWatcher(checkPending) {
    const startedAt = now();
    const deadline = startedAt + timeoutMs;
    const before = getStatus();
    const stop = optionalStat(stopFile);
    if (stop) {
      while (readController() && now() < deadline) await wait(pollMs);
      if (readController()) throw wakeError("WAKE_STILL_STOPPING", "The previous wake watcher is still stopping.");
      if (!stop.isFile()) throw wakeError("WAKE_BAD_STOP_MARKER", "The watcher stop marker is not a regular file.");
    }

    if (checkPending && (stop || !readController())) {
      const files = readQueue();
      const taskIds = files.map(file => WAKE_NAME.exec(file)?.[1]);
      if (taskIds.some(taskId => !taskId)) throw wakeError("WAKE_TASK_UNAVAILABLE", "The queue contains an unrecognized wake file.");
      const models = readWakeModels(config);
      const confirm = taskIds.length ? await checkPending(taskIds, models) : null;
      if (JSON.stringify(readQueue()) !== JSON.stringify(files) || JSON.stringify(readWakeModels(config)) !== JSON.stringify(models)) {
        throw wakeError("WAKE_QUEUE_CHANGED", "The wake queue or model settings changed. Refresh and try again.");
      }
      const blocked = confirm?.();
      if (blocked) throw wakeError(blocked.code, blocked.message);
    }

    if (stop) {
      const current = optionalStat(stopFile);
      if (current?.ino !== stop.ino || current?.mtimeMs !== stop.mtimeMs) {
        throw wakeError("WAKE_STOP_CHANGED", "The watcher stop marker changed. Refresh and try again.");
      }
      fs.unlinkSync(stopFile);
    }

    if (!readController()) {
      try { await startWatcher(taskName); } catch (error) {
        throw wakeError("WAKE_START_FAILED", "Windows could not start the existing wake watcher task.", error);
      }
    }

    while (now() < deadline) {
      const status = getStatus();
      if (status.state === "running" && (before.waiting < CAPACITY || status.waiting < CAPACITY)) return status;
      const { failure } = controllerEvents(logPath);
      if (failure?.at >= startedAt && status.state === "paused") {
        throw wakeError("WAKE_START_FAILED", `The wake watcher stopped: ${failure.message}`);
      }
      await wait(pollMs);
    }
    if (getStatus().state === "running") {
      throw wakeError("WAKE_QUEUE_STILL_FULL", "The watcher is running, but it did not free a queue slot.");
    }
    throw wakeError("WAKE_START_TIMEOUT", "The wake watcher did not confirm startup in time.");
  }

  function resume(checkPending) {
    if (!resuming) resuming = resumeWatcher(checkPending).finally(() => { resuming = null; });
    return resuming;
  }

  function queueWake(taskId) {
    const files = readQueue();
    if (files.some(file => WAKE_NAME.exec(file)?.[1] === taskId)) {
      throw wakeError("WAKE_ALREADY_WAITING", `${taskId} is already waiting in the wake queue.`);
    }
    if (files.length >= CAPACITY) {
      throw wakeError("WAKE_QUEUE_FULL", "Five wakes are already waiting. Resume the watcher to free a slot.");
    }
    const stamp = new Date(now()).toISOString().replace(/[-:.]/g, "");
    const name = `${stamp}-${taskId}.wake`;
    const pending = path.join(queueDir, `.${randomUUID()}.pending`);
    fs.writeFileSync(pending, taskId, { flag: "wx" });
    try {
      // Publish a complete file atomically and never overwrite another producer’s wake.
      fs.linkSync(pending, path.join(queueDir, name));
    } finally {
      try { fs.rmSync(pending, { force: true }); } catch (error) {
        console.error("Could not remove temporary wake file", error.message);
      }
    }
    return { result: "QUEUED", taskId, stamp };
  }

  function dispatch({ taskId, agent, requestId }, readTask, check = beforeWake) {
    if (typeof taskId !== "string" || !TASK_ID.test(taskId)
        || typeof requestId !== "string" || !REQUEST_ID.test(requestId) || !AGENTS.includes(agent)) {
      throw wakeError("WAKE_BAD_REQUEST", "Choose a board row and an agent.");
    }
    if (!WINDOWS_LANES.includes(agent)) {
      throw wakeError("WAKE_AGENT_UNAVAILABLE", `${agent} has no route on this wake bridge.`);
    }
    for (const [id, receipt] of receipts) {
      if (receipt.doneAt !== null && now() - receipt.doneAt >= RECEIPT_TTL_MS) receipts.delete(id);
    }
    const previous = receipts.get(requestId);
    if (previous) {
      if (previous.taskId !== taskId || previous.agent !== agent) {
        throw wakeError("WAKE_REQUEST_REUSED", "This wake request is for another board row or agent.");
      }
      return previous.result;
    }
    if (receipts.size >= MAX_RECEIPTS) throw wakeError("WAKE_BUSY", "Too many recent wake requests. Try again later.");
    const receipt = { taskId, agent, doneAt: null };
    receipt.result = Promise.resolve().then(async () => {
      const task = await readTask(taskId);
      if (task.assignee !== agent) {
        throw wakeError("WAKE_OWNER_MISMATCH", `Agent Tasks assigns ${taskId} to ${task.assignee}. The bridge reads that assignment.`);
      }
      if (!check) throw wakeError("WAKE_PREFLIGHT_UNAVAILABLE", "Worker preflight is unavailable.");
      const model = readWakeModels(config).find(entry => entry.agent === agent);
      const ready = await check({ taskId, agent, model });
      const blocked = ready.ok ? ready.confirm?.() : ready;
      if (blocked) throw wakeError(blocked.code, blocked.message);
      const current = readWakeModels(config).find(entry => entry.agent === agent);
      if (current?.modelId !== model?.modelId || current?.effort !== model?.effort) {
        throw wakeError("WAKE_QUEUE_CHANGED", "The wake model settings changed. Refresh and try again.");
      }
      const queued = queueWake(taskId);
      receipt.doneAt = now();
      return { ...queued, agent };
    }).catch(error => {
      receipts.delete(requestId);
      throw error;
    });
    receipts.set(requestId, receipt);
    return receipt.result;
  }

  return { getStatus, resume, dispatch };
}

module.exports = { createBoardWakeBridge };
