"use strict";

const { randomUUID } = require("node:crypto");
const { lstatSync, realpathSync, statSync } = require("node:fs");
const path = require("node:path");
const { createDispatchQueue, chicagoDay, DAILY_LIMIT } = require("./dispatcher-store.cjs");
const { dispatchFailureNote, isExcludedDispatchTask, terminalBoardStatus } = require("./board-status.cjs");

const ASSIGNEES = new Map([
  ["claude", "claude"], ["codex", "codex"], ["gemini", "antigravity"],
  ["antigravity", "antigravity"], ["gemini/antigravity", "antigravity"], ["juno", "juno"],
]);
const STANDING_ROWS = new Set(["P83", "P363", "P364", "P367"]);
const TASK_ID = /^P[1-9]\d*$/;
const REQUEST_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const DO_NOT_START = /\b(?:do not|don't|never) (?:auto[- ]?)?(?:start|launch|run|dispatch|wake|pick up)\b/i;
const HOLD = /\b(?:hold|held|paused|blocked|manual only|(?:wait|waiting) (?:on|for) (?:dom|owner|approval)|needs (?:owner )?approval)\b/i;
const HOLD_TITLE = /^\[?(?:on hold|hold|held|paused|blocked|manual only|waiting (?:on|for) (?:dom|owner|approval))\b/i;
const STANDING = /\b(?:standing|recurring|reference only|reference row|pinned)\b/i;
const TRIAL_TITLE = /^(?:\[trial\]|trial\s*[:-]|trial\s+(?:row|only)\b|trial$)/i;

function dispatcherMode(profile) {
  const mode = profile.dispatcher?.mode;
  return mode === "live" || mode === "off" ? mode : "shadow";
}

function classify(task, counts, profile) {
  const { id, title, description, notes, flags, status } = task;
  if (isProtectedTask(profile, task)) return "excluded_project";
  if (!TASK_ID.test(id) || counts.get(id) !== 1) return "duplicate_id";
  const titles = [title, description ?? title, titleProjectDescription(profile, task)];
  const category = [status, flags].join(" ");
  if (STANDING_ROWS.has(id) || STANDING.test([title, notes, category].join(" "))
      || /\breference\b/i.test(category) || titles.some(text => /^\[?reference\b/i.test(text))) {
    return "standing_or_reference";
  }
  if (titles.some(text => TRIAL_TITLE.test(text)) || /\btrial\b/i.test(category)
      || /\btrial (?:row|only)\b|^\s*(?:type|category):\s*trial\s*$/im.test(notes)) return "trial";
  if (!/^open$/i.test(status)) return "not_open";
  if (!title) return "missing_task";
  if (HOLD.test([notes, flags].join(" ")) || titles.some(text => HOLD_TITLE.test(text))
      || [title, notes, flags].some(value => DO_NOT_START.test(value))) {
    return "held";
  }
  return null;
}

function processExists(pid, { harness = false, workerPath } = {}) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === "EPERM") return true;
    if (error.code !== "ESRCH") return undefined;
    if (!harness) return false;
  }
  // On Windows a command shim can exit while the real CLI remains alive.
  if (process.platform === "win32") return /\.(?:cmd|bat)$/i.test(workerPath || "") ? undefined : false;
  try { process.kill(-pid, 0); return true; } catch (error) {
    if (error.code === "EPERM") return true;
    return error.code === "ESRCH" ? false : undefined;
  }
}

const field = value => typeof value === "string" ? value.trim() : "";
const supplied = value => Boolean(field(value)) && !/^(?:tbd|tba|todo|n\/a|none|[-?]+)$/i.test(field(value));
const agentFor = task => ASSIGNEES.get(field(task.assignee).toLowerCase()) || null;

function insideDirectory(directory, file) {
  const relative = path.relative(directory, file);
  return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function specFileStatus(cwd, specFile) {
  // A board reference can name a local workspace file with a relative or absolute path.
  // Exclude network and device path syntax before touching the filesystem.
  const localPath = process.platform === "win32" ? specFile.replace(/^[a-z]:[\\/]/i, "") : specFile;
  if (/^[\\/]{2}|[\x00-\x1f]/.test(specFile) || /^[a-z][a-z\d+.-]*:/i.test(localPath)
      || (process.platform === "win32" && localPath.includes(":"))) return "invalid";
  try {
    const workspace = path.resolve(cwd);
    const file = path.resolve(workspace, specFile);
    if (!insideDirectory(workspace, file)) return "invalid";
    // Verify the nearest existing parent so a missing file beyond a symlink cannot qualify.
    let existing = file;
    while (path.relative(workspace, existing) && !lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
    const realWorkspace = realpathSync(workspace);
    const realExisting = realpathSync(existing);
    if (path.relative(workspace, existing) && !insideDirectory(realWorkspace, realExisting)) return "invalid";
    const stat = statSync(realExisting);
    if (existing !== file) return stat.isDirectory() ? "missing" : "invalid";
    return stat.isFile() && stat.size > 0 ? "available" : "invalid";
  } catch { return "invalid"; }
}

const labelsFor = entry => [entry.name, entry.repo, ...(entry.aliases || [])].filter(Boolean);

function projectTitleSuffix(project, entry) {
  const key = project.toLowerCase();
  let prefixLength = 0;
  for (const label of labelsFor(entry)) {
    if (key.startsWith(label.toLowerCase()) && /\s/.test(project.charAt(label.length))) {
      prefixLength = Math.max(prefixLength, label.length);
    }
  }
  return prefixLength ? project.slice(prefixLength).trim() : "";
}

function matchingProjects(profile, project, titleProject) {
  if (!project) return [];
  const key = project.toLowerCase();
  const projects = profile.projects || [];
  const exact = projects.filter(entry => (path.isAbsolute(project) && entry.path && !path.relative(entry.path, project))
    || labelsFor(entry).some(label => label.toLowerCase() === key));
  if (exact.length || key !== titleProject?.toLowerCase() || path.isAbsolute(project)) return exact;
  return projects.filter(entry => projectTitleSuffix(project, entry));
}

function titleProjectDescription(profile, { titleProject }) {
  if (!titleProject) return "";
  const matches = matchingProjects(profile, titleProject, titleProject);
  if (matches.length !== 1 || labelsFor(matches[0]).some(label => label.toLowerCase() === titleProject.toLowerCase())) return "";
  return projectTitleSuffix(titleProject, matches[0]);
}

function protectedProject(projects) {
  return projects.some(({ name, repo, path, aliases }) =>
    isExcludedDispatchTask({ title: name, project: repo, specFile: path })
    || aliases?.some(alias => isExcludedDispatchTask({ project: alias })));
}

const projectLabels = task => [field(task.project), ...(task.projectMarkers || [])].filter(Boolean);

function projectsForTaskId(profile, task) {
  if (!TASK_ID.test(task.id) || projectLabels(task).length) return [];
  const id = task.id.toLowerCase();
  return (profile.projects || []).filter(entry => entry.aliases?.some(alias => alias.toLowerCase() === id));
}

function isProtectedTask(profile, task) {
  return isExcludedDispatchTask(task)
    || projectLabels(task).some(label => protectedProject(matchingProjects(profile, label, task.titleProject)))
    || protectedProject(projectsForTaskId(profile, task));
}

function validateHandoff(profile, task, agent) {
  const errors = [];
  const warnings = [];
  if (!agent) errors.push(field(task.assignee) ? "invalid_recipient" : "missing_recipient");

  const project = field(task.project);
  const matches = project ? matchingProjects(profile, project, task.titleProject) : projectsForTaskId(profile, task);
  if (isProtectedTask(profile, task)) return { errors, excludedProject: true };
  const otherLabels = (task.projectMarkers || []).filter(label => label.toLowerCase() !== project.toLowerCase());
  const ambiguous = otherLabels.some(label => {
    const alternatives = matchingProjects(profile, label, task.titleProject);
    return matches.length !== 1 || alternatives.length !== 1 || alternatives[0] !== matches[0];
  });
  let cwd;
  if (ambiguous || matches.length > 1) errors.push("ambiguous_project");
  else if (matches.length === 0) errors.push(project ? "unmapped_project" : "missing_project");
  else {
    try {
      const directory = matches[0].path;
      if (directory && path.isAbsolute(directory) && statSync(directory, { throwIfNoEntry: false })?.isDirectory()) cwd = directory;
    } catch { /* Unreadable workspaces also fail validation. */ }
    if (!cwd) errors.push("project_path_unavailable");
  }

  const specFile = field(task.specFile);
  const hasSpecText = supplied(task.specText);
  const specStatus = specFile && cwd ? specFileStatus(cwd, specFile) : null;
  const hasSpecFile = specStatus === "available";
  if (!specFile && !hasSpecText) errors.push("missing_spec");
  if (specStatus === "missing" && hasSpecText) warnings.push("spec_file_unavailable");
  else if (specStatus && !hasSpecFile) errors.push("spec_file_unavailable");
  const description = (field(task.description ?? task.title) || titleProjectDescription(profile, task))
    .replace(/^[ \t]*(?:project|spec file|result recipient)[ \t]*:[^\r\n]*$/gim, "")
    .replace(/^[ \t]*(?:urgent[ \t]+)?(?:spec(?:[ \t]+(?:text|[a-z]|\d+))?|acceptance criteria)[ \t]*:([^\r\n]*)$/gim,
      (_, value) => supplied(value) ? value : "").trim();
  const hasDescription = supplied(description) && /[\p{L}\p{N}]/u.test(description);
  const describesWork = hasDescription && /\p{L}[\p{L}\p{N}'-]*\s+\S/u.test(description);
  if (!hasDescription || (!supplied(task.acceptanceCriteria) && !describesWork && !hasSpecText && !hasSpecFile)) {
    errors.push("missing_acceptance_criteria");
  }
  if (!supplied(task.resultRecipient)) errors.push("missing_result_recipient");
  return { cwd, errors, warnings };
}

function matchesWorkerConfig(profile, task, worker) {
  const model = profile.dispatcher?.models?.[worker.provider];
  const agent = agentFor(task);
  if (dispatcherMode(profile) !== "live" || agent !== worker.provider || profile.models?.disabledProviders?.includes(agent)
      || model?.modelId !== worker.model || model?.effort !== worker.effort) return false;
  const { cwd, errors } = validateHandoff(profile, task, agent);
  return errors.length === 0 && Boolean(cwd) && cwd === worker.cwd;
}

const dispatchError = (code, message) => Object.assign(new Error(message), { code });
const pollKey = boardId => `dispatcher:poll:${boardId}`;
const dispatchable = job => job?.state === "queued" || job?.state === "retry_pending";

function readDispatcherStatus(store, profile, boardId, now = Date.now, queue = createDispatchQueue(store.db, now)) {
  return {
    mode: dispatcherMode(profile), day: chicagoDay(now()), limit: DAILY_LIMIT,
    starts: queue.starts(), slotsUsed: queue.slotsUsed(),
    lastPoll: boardId ? store.getKv(pollKey(boardId)) : null,
    jobs: boardId ? queue.list(boardId).map(({ board_id, payload_json, pid, ...job }) => job) : [],
  };
}

function junoReceipt(job) {
  const { task } = JSON.parse(job.payload_json);
  return {
    requestId: job.run_id, task, startedAt: job.started_at, finishedAt: job.finished_at,
    ...(job.result_json ? { result: JSON.parse(job.result_json).text } : {}),
  };
}

function createDispatcher({
  store, getProfile, boardId, readBoard, preflight, launchLocal,
  now = Date.now, isAlive = processExists, pollMs = 60000,
}) {
  const queue = createDispatchQueue(store.db, now);
  let pending;
  let timer;
  let stopping = false;
  let candidates = [];
  const mode = () => dispatcherMode(getProfile());
  const junoEnabled = () => mode() === "live" && getProfile().dispatcher?.junoEnabled === true;
  const canStart = () => !stopping && mode() === "live" && !store.getQueueState().paused;

  function failureNotes(failures) {
    const entries = new Map();
    for (const failure of failures) {
      const notes = entries.get(failure.task_id) || [];
      notes.push(dispatchFailureNote({ runId: failure.run_id, failedAt: failure.failed_at, reason: failure.reason }));
      entries.set(failure.task_id, notes);
    }
    return (id, note) => {
      for (const entry of entries.get(id) || []) {
        if (note === entry) note = "";
        else if (note.startsWith(`${entry}\n\n`)) note = note.slice(entry.length + 2);
        else note = note.replace(`\n\n${entry}`, "");
      }
      return note;
    };
  }

  async function readEligible(stripLatestNote = failureNotes(queue.listFailures(boardId))) {
    const { tasks, limited } = await readBoard({ stripLatestNote });
    if (limited) throw dispatchError("BOARD_SCAN_INCOMPLETE", "The dispatcher could not verify the full Tasks grid.");
    const counts = new Map();
    for (const { id } of tasks) counts.set(id, (counts.get(id) || 0) + 1);
    const profile = getProfile();
    return tasks.map(task => {
      const agent = agentFor(task);
      const reason = classify(task, counts, profile);
      if (reason) return { task, agent, reason };
      const { errors, warnings, excludedProject } = validateHandoff(profile, task, agent);
      if (excludedProject) return { task, agent, reason: "excluded_project" };
      return { task, agent, ...(errors.length ? { reason: "bad_handoff", validationErrors: errors } : {}),
        ...(warnings.length ? { validationWarnings: warnings } : {}) };
    }).sort((a, b) => (a.task.order ?? Infinity) - (b.task.order ?? Infinity));
  }

  async function prepareLocal(task, agent) {
    const profile = getProfile();
    const { cwd, errors } = validateHandoff(profile, task, agent);
    if (errors.length || !cwd) return { reason: "awaiting_preflight" };
    const { modelId, effort } = profile.dispatcher?.models?.[agent] || {};
    if (typeof modelId !== "string" || !modelId.trim()) return { reason: "model_not_configured" };
    if (profile.models?.disabledProviders?.includes(agent)) return { reason: "provider_disabled" };
    let ready;
    try {
      ready = await preflight.check({ provider: agent, taskId: task.id, modelId, effort, cwd, blockConnectors: true });
    } catch {
      return { reason: "preflight_failed" };
    }
    if (!ready?.ok || !ready.workerPath) return { reason: ready?.code || "preflight_failed" };
    return { task, worker: { provider: agent, model: modelId, effort, workerPath: ready.workerPath, cwd }, confirm: ready.confirm };
  }

  async function prepareCandidates() {
    const prepared = new Map();
    let available = DAILY_LIMIT - queue.slotsUsed();
    for (const task of candidates) {
      if (!canStart() || available <= 0) break;
      if (!dispatchable(queue.get(boardId, task.id))) continue;
      const result = await prepareLocal(task, agentFor(task));
      prepared.set(task.id, result);
      if (result.worker) available--;
    }
    return prepared;
  }

  async function startLocal(task, agent, prepared) {
    if (queue.slotsUsed() >= DAILY_LIMIT) return "daily_limit";
    if (!prepared) return "awaiting_preflight";
    if (prepared.reason) return prepared.reason;
    if (JSON.stringify(prepared.task) !== JSON.stringify(task)) return "row_changed";
    if (!canStart()) return "paused";
    const { worker } = prepared;
    if (!matchesWorkerConfig(getProfile(), task, worker)) return "worker_config_changed";
    const confirmedBlock = prepared.confirm?.();
    if (confirmedBlock) return confirmedBlock.code || "preflight_failed";

    const runId = randomUUID();
    const prior = queue.get(boardId, task.id);
    if (prior?.state === "retry_pending") {
      const checkpoint = JSON.parse(queue.getClaim(prior.run_id).checkpoint_json);
      // The leading marker is derived from the title, and older checkpoints lack this field.
      const handoff = value => JSON.stringify(value, (key, entry) => key === "titleProject" ? undefined : entry);
      if (handoff(checkpoint.task) !== handoff(task)) return "checkpoint_changed";
    }
    if (!queue.authorize(boardId, task.id, agent, runId, { task, worker })) {
      return queue.slotsUsed() >= DAILY_LIMIT ? "daily_limit" : "already_claimed";
    }
    let pid;
    try {
      pid = await launchLocal(runId);
    } catch (error) {
      queue.fail(runId, { kind: "worker_unavailable", reason: error.message || String(error) }, { expectedState: "reserved" });
      return "worker_unavailable";
    }
    queue.noteLaunched(runId, pid);
    return "worker_handoff";
  }

  async function poll() {
    const currentMode = mode();
    if (!boardId || currentMode === "off") return;
    const at = now();
    const decisions = [];
    const backlog = [];
    const terminalRows = [];
    let failureReports = [];
    try {
      if (currentMode === "live") queue.recover(isAlive);
      const failures = queue.listFailures(boardId);
      const stripLatestNote = failureNotes(failures);
      // Preflight prior candidates first, then refresh the board once before any launch.
      const prepared = currentMode === "live" ? await prepareCandidates() : new Map();
      let projected = queue.slotsUsed();
      const rows = await readEligible(stripLatestNote);
      if (currentMode === "live") {
        // Sheets cannot bind a positional mutation to the row we read. Keep both terminal
        // observations and failure reports local so a reorder cannot affect another task.
        for (const { task: { id, status } } of rows) {
          if (TASK_ID.test(id) && terminalBoardStatus(status)) {
            terminalRows.push({ id, status, reason: "archive_disabled_no_identity_checked_delete" });
          }
        }
        const excluded = new Set(rows.filter(row => row.reason === "excluded_project").map(({ task }) => task.id));
        const profile = getProfile();
        failureReports = failures.filter(failure => failure.reported_at === null && !excluded.has(failure.task_id)
          && !isProtectedTask(profile, JSON.parse(failure.task_json)))
          .map(failure => ({ id: failure.task_id, runId: failure.run_id, reason: failure.reason,
            code: "BOARD_NOTE_WRITE_DISABLED_NO_IDENTITY_CHECK" }));
      }
      candidates = currentMode === "live" ? rows.filter(({ agent, reason }) =>
        !reason && agent !== "juno").map(({ task }) => structuredClone(task)) : [];
      for (const { task, agent, reason: skipped, validationErrors, validationWarnings } of rows) {
        if (skipped === "standing_or_reference" || skipped === "trial") {
          backlog.push({ id: task.id, title: task.title, assignee: task.assignee, status: task.status, reason: skipped });
          continue;
        }
        let reason = skipped;
        const prior = queue.get(boardId, task.id);
        if (prior && (!dispatchable(prior) || (prior.state === "retry_pending" && prior.agent !== agent)) && !reason) reason = prior.state;
        if (!reason && currentMode === "shadow") {
          reason = store.getQueueState().paused ? "paused" : projected < DAILY_LIMIT ? "would_dispatch" : "daily_limit";
          if (reason === "would_dispatch") projected++;
        }
        if (!reason && currentMode === "live" && mode() === "live" && !stopping) {
          const job = queue.enqueue(boardId, task.id, agent);
          if (!dispatchable(job)) reason = job.state;
          else if (!canStart()) reason = "paused";
          else if (agent === "juno") reason = junoEnabled() ? "awaiting_recipient" : "recipient_not_configured";
          else reason = await startLocal(task, agent, prepared.get(task.id));
        }
        if (currentMode === "live" && mode() === "live" && reason && reason !== "worker_handoff") {
          queue.setReason(boardId, task.id, reason);
        }
        const job = queue.get(boardId, task.id);
        const failureReason = ["retry_pending", "failed", "interrupted"].includes(job?.state) ? job.reason : null;
        decisions.push({ id: task.id, agent, reason: reason || "paused",
          ...(validationErrors ? { validationErrors } : {}), ...(validationWarnings ? { validationWarnings } : {}),
          ...(failureReason ? { failureReason } : {}) });
      }
      store.setKv(pollKey(boardId), { at, mode: currentMode, decisions, backlog, failureReports, terminalRows });
    } catch (error) {
      candidates = [];
      store.setKv(pollKey(boardId), { at, mode: currentMode, decisions, backlog, failureReports, terminalRows,
        error: error.code || "DISPATCH_POLL_FAILED" });
    }
  }

  function tick() {
    if (!pending && !stopping) pending = poll().finally(() => { pending = null; });
    return pending;
  }

  function start() {
    if (!boardId || timer || stopping) return;
    const run = () => { tick()?.catch(() => {}); };
    timer = setInterval(run, pollMs);
    timer.unref();
    run();
  }

  async function stop() {
    stopping = true;
    clearInterval(timer);
    await pending;
  }

  function junoWork() {
    const jobs = junoEnabled() && boardId ? queue.list(boardId).filter(job => job.agent === "juno") : [];
    const lastPoll = store.getKv(pollKey(boardId));
    const offers = lastPoll?.decisions.filter(row => row.reason === "awaiting_recipient").map(row => row.id) || [];
    const queued = new Set(jobs.filter(job => job.state === "queued").map(job => job.task_id));
    return {
      queued: canStart() ? offers.filter(id => queued.has(id)) : [],
      running: jobs.filter(job => job.state === "running").map(junoReceipt),
    };
  }

  function existingJunoReceipt(taskId, requestId) {
    const job = queue.findRun(requestId);
    if (!job) return null;
    if (job.board_id !== boardId || job.agent !== "juno" || job.task_id !== taskId) {
      throw dispatchError("DISPATCH_CONFLICT", "This request ID is already in use.");
    }
    return junoReceipt(job);
  }

  // This is called only after the Muse connector authenticated the ready recipient.
  // Juno calls it when able to begin immediately. A successful receipt is the authorization to start.
  async function acceptJuno(taskId, requestId) {
    if (typeof taskId !== "string" || !TASK_ID.test(taskId) || typeof requestId !== "string" || !REQUEST_ID.test(requestId)) {
      throw dispatchError("DISPATCH_BAD_REQUEST", "Supply an Agent Tasks ID and a unique request UUID.");
    }
    const previous = existingJunoReceipt(taskId, requestId);
    if (previous) return previous;
    if (!canStart() || !junoEnabled() || !boardId) throw dispatchError("DISPATCH_CONFLICT", "Juno dispatch is paused.");
    const current = (await readEligible()).find(item => item.task.id === taskId);
    const retry = existingJunoReceipt(taskId, requestId);
    if (retry) return retry;
    if (current?.validationErrors && junoEnabled()) {
      const key = pollKey(boardId);
      const lastPoll = store.getKv(key);
      const offer = lastPoll?.decisions.find(row => row.id === taskId && row.reason === "awaiting_recipient");
      if (offer) {
        Object.assign(offer, { agent: current.agent, reason: current.reason, validationErrors: current.validationErrors });
        store.setKv(key, lastPoll);
        queue.setReason(boardId, taskId, current.reason);
      }
    }
    if (!canStart() || !junoEnabled() || !current || current.reason || current.agent !== "juno"
        || queue.get(boardId, taskId)?.state !== "queued") {
      throw dispatchError("DISPATCH_CONFLICT", "This task is no longer available for Juno.");
    }
    const job = queue.authorize(boardId, taskId, "juno", requestId, { task: current.task }, { accepted: true });
    if (!job) throw dispatchError("DISPATCH_CONFLICT", "The daily limit was reached or the task is no longer available.");
    return junoReceipt(job);
  }

  function finishJuno(requestId, result) {
    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId) || typeof result !== "string" || !result.trim() || result.length > 64 * 1024) {
      throw dispatchError("DISPATCH_BAD_REQUEST", "Supply the accepted request UUID and a nonempty result of at most 65536 characters.");
    }
    const job = queue.findRun(requestId);
    if (!job || job.board_id !== boardId || job.agent !== "juno") {
      throw dispatchError("DISPATCH_CONFLICT", "No Juno receipt matches this request.");
    }
    return junoReceipt(queue.finish(requestId, { text: result }));
  }

  return {
    tick, start, stop, junoWork, acceptJuno, finishJuno,
    status: () => readDispatcherStatus(store, getProfile(), boardId, now, queue),
  };
}

module.exports = { createDispatcher, readDispatcherStatus, matchesWorkerConfig };
