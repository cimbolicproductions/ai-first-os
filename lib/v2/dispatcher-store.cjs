"use strict";

const { hostname } = require("node:os");
const { MAX_RETRIES, RETRYABLE_FAILURES, mayPerformExternalAction, unconfirmedAction } = require("./run-reliability.cjs");

const DAILY_LIMIT = 6;
const LEASE_MS = 2 * 60 * 1000;
const HEARTBEAT_MS = 30_000;
const chicagoDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
});
const chicagoDay = at => chicagoDate.format(at);
function taskMayPerformExternalAction(task) {
  const { title, notes, flags, specFile, specText, acceptanceCriteria, resultRecipient } = task || {};
  return mayPerformExternalAction(title, notes, flags, specFile, specText, acceptanceCriteria, resultRecipient);
}

function createDispatchQueue(db, now = Date.now, machine = hostname()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_dispatches (
      board_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      reason TEXT,
      run_id TEXT UNIQUE,
      payload_json TEXT,
      start_day TEXT,
      reserved_at INTEGER,
      pid INTEGER,
      started_at INTEGER,
      finished_at INTEGER,
      result_json TEXT,
      PRIMARY KEY (board_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS board_dispatches_start_day ON board_dispatches(start_day);
    CREATE TABLE IF NOT EXISTS board_dispatch_claims (
      run_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      machine TEXT NOT NULL,
      worker_pid INTEGER,
      harness_pid INTEGER,
      heartbeat_at INTEGER NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      stopped_at INTEGER,
      started_at INTEGER,
      start_day TEXT,
      attempt INTEGER NOT NULL,
      previous_run_id TEXT,
      checkpoint_json TEXT NOT NULL,
      result_json TEXT
    );
    CREATE INDEX IF NOT EXISTS board_dispatch_claims_start_day ON board_dispatch_claims(start_day);
    CREATE TABLE IF NOT EXISTS board_dispatch_failures (
      run_id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      task_json TEXT NOT NULL,
      failed_at INTEGER NOT NULL,
      reason TEXT NOT NULL,
      write_started_at INTEGER,
      reported_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS board_dispatch_failures_board_task ON board_dispatch_failures(board_id, task_id);
  `);

  const get = (boardId, taskId) => db.prepare("SELECT * FROM board_dispatches WHERE board_id = ? AND task_id = ?").get(boardId, taskId);
  const findRun = runId => db.prepare("SELECT * FROM board_dispatches WHERE run_id = ?").get(runId);
  const getClaim = runId => db.prepare("SELECT * FROM board_dispatch_claims WHERE run_id = ?").get(runId);
  function countStarts(day) {
    return db.prepare(`SELECT
      (SELECT count(*) FROM board_dispatch_claims WHERE start_day = ?)
      + (SELECT count(*) FROM board_dispatches AS job WHERE start_day = ? AND started_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM board_dispatch_claims AS claim WHERE claim.run_id = job.run_id)) AS total
    `).get(day, day).total;
  }
  function countSlots(day) {
    return countStarts(day) + db.prepare("SELECT count(*) AS total FROM board_dispatches WHERE state IN ('reserved', 'launching')").get().total;
  }
  function enqueue(boardId, taskId, agent) {
    db.prepare(`
      INSERT INTO board_dispatches (board_id, task_id, agent) VALUES (?, ?, ?)
      ON CONFLICT (board_id, task_id) DO UPDATE SET agent = excluded.agent
      WHERE state = 'queued' AND agent != excluded.agent
    `).run(boardId, taskId, agent);
    return get(boardId, taskId);
  }

  function setReason(boardId, taskId, reason) {
    db.prepare("UPDATE board_dispatches SET reason = ? WHERE board_id = ? AND task_id = ? AND state = 'queued'")
      .run(reason, boardId, taskId);
  }

  // Read the clock after acquiring the write lock, which may wait across midnight.
  function writeAt(operation) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const at = now();
      const result = operation(at, chicagoDay(at));
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function authorize(boardId, taskId, agent, runId, payload, { accepted = false } = {}) {
    return writeAt((at, day) => {
      const job = get(boardId, taskId);
      if (!job || job.agent !== agent || countSlots(day) >= DAILY_LIMIT) return null;
      const retrying = job.state === "retry_pending" && !accepted;
      if (!retrying && job.state !== "queued") return null;
      const previous = retrying ? getClaim(job.run_id) : null;
      if (retrying && (previous?.stopped_at == null || previous.attempt > MAX_RETRIES)) return null;
      const checkpoint = previous ? JSON.parse(previous.checkpoint_json) : {
        stage: accepted ? "muse_assignment" : "read_only_review",
        task: payload.task,
        externalActionPossible: taskMayPerformExternalAction(payload.task),
      };
      if (previous && JSON.stringify(checkpoint.task) !== JSON.stringify(payload.task)) return null;
      db.prepare(`
        INSERT INTO board_dispatch_claims (
          run_id, owner, machine, heartbeat_at, lease_expires_at, started_at, start_day, attempt, previous_run_id, checkpoint_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(runId, agent, accepted ? "muse" : machine, at, at + LEASE_MS, accepted ? at : null, accepted ? day : null,
        (previous?.attempt || 0) + 1, previous?.run_id ?? null, JSON.stringify(checkpoint));
      return db.prepare(`
        UPDATE board_dispatches
        SET state = ?, run_id = ?, start_day = ?, reserved_at = ?, started_at = ?, finished_at = NULL, pid = NULL,
          payload_json = ?, result_json = NULL, reason = NULL
        WHERE board_id = ? AND task_id = ?
        RETURNING *
      `).get(accepted ? "running" : "reserved", runId, day, at, accepted ? at : null,
        JSON.stringify({ ...payload, task: checkpoint.task }), boardId, taskId);
    });
  }

  function noteLaunched(runId, pid) {
    if (!Number.isInteger(pid) || pid < 1) return;
    db.prepare(`
      UPDATE board_dispatch_claims SET worker_pid = ? WHERE run_id = ? AND machine = ? AND stopped_at IS NULL
        AND EXISTS (SELECT 1 FROM board_dispatches WHERE run_id = ? AND state = 'reserved')
    `).run(pid, runId, machine, runId);
  }

  function beginLocal(runId, pid) {
    return writeAt((at, day) => {
      const claim = getClaim(runId);
      if (claim?.machine !== machine || claim.stopped_at !== null || claim.lease_expires_at <= at) return null;
      if (claim.worker_pid !== null && claim.worker_pid !== pid) return null;
      const job = db.prepare(`
        UPDATE board_dispatches SET state = 'launching'
        WHERE run_id = ? AND state = 'reserved' AND start_day = ?
        RETURNING *
      `).get(runId, day);
      if (job) db.prepare("UPDATE board_dispatch_claims SET worker_pid = ? WHERE run_id = ?").run(pid, runId);
      return job || null;
    });
  }

  function heartbeat(runId) {
    return writeAt(at => db.prepare(`
      UPDATE board_dispatch_claims SET heartbeat_at = ?, lease_expires_at = ?
      WHERE run_id = ? AND machine = ? AND stopped_at IS NULL
        AND EXISTS (SELECT 1 FROM board_dispatches WHERE run_id = ? AND state IN ('launching', 'running'))
    `).run(at, at + LEASE_MS, runId, machine, runId).changes === 1);
  }

  function recordStart(runId, harnessPid = null) {
    return writeAt((at, day) => {
      const claim = getClaim(runId);
      if (claim?.machine !== machine || claim.stopped_at !== null || claim.lease_expires_at <= at) return false;
      const started = db.prepare(`
        UPDATE board_dispatches SET state = 'running', started_at = ?, start_day = ?
        WHERE run_id = ? AND state = 'launching' AND reserved_at > ?
      `).run(at, day, runId, at - LEASE_MS).changes === 1;
      if (started) db.prepare(`
        UPDATE board_dispatch_claims SET started_at = ?, start_day = ?, harness_pid = ?, heartbeat_at = ?, lease_expires_at = ?
        WHERE run_id = ?
      `).run(at, day, harnessPid, at, at + LEASE_MS, runId);
      return started;
    });
  }

  function recordExternalAction(runId) {
    db.prepare(`
      UPDATE board_dispatch_claims SET checkpoint_json = json_set(checkpoint_json, '$.externalActionPossible', json('true'))
      WHERE run_id = ? AND started_at IS NOT NULL AND stopped_at IS NULL
    `).run(runId);
  }

  function settle(runId, { state, reason = null, result, confirmedStopped = true }, at) {
    const resultJson = JSON.stringify(result);
    db.prepare("UPDATE board_dispatch_claims SET stopped_at = ?, result_json = ? WHERE run_id = ?")
      .run(confirmedStopped ? at : null, resultJson, runId);
    db.prepare(`
      UPDATE board_dispatches SET state = ?, reason = ?, finished_at = ?, result_json = ?
      WHERE run_id = ?
    `).run(state, reason, at, resultJson, runId);
    return findRun(runId);
  }

  function finish(runId, result) {
    return writeAt(at => {
      const job = findRun(runId);
      return job?.state === "running" ? settle(runId, { state: "finished", result }, at) : job;
    });
  }

  function recordFailure(job, failure, at, { externalAction = false, text, interrupted = false, confirmedStopped = true } = {}) {
    const claim = getClaim(job.run_id);
    const checkpoint = claim && JSON.parse(claim.checkpoint_json);
    const task = checkpoint?.task || JSON.parse(job.payload_json)?.task;
    if (externalAction || (job.started_at !== null && (checkpoint?.externalActionPossible || taskMayPerformExternalAction(task)))) {
      failure = unconfirmedAction(failure);
    }
    const retry = confirmedStopped && claim?.attempt <= MAX_RETRIES && RETRYABLE_FAILURES.has(failure.kind);
    const result = { ok: false, failure: failure.kind, reason: failure.reason, ...(text ? { text } : {}) };
    const state = retry ? "retry_pending" : interrupted && failure.kind === "worker_interrupted" ? "interrupted" : "failed";
    if (task) db.prepare(`
      INSERT INTO board_dispatch_failures (run_id, board_id, task_id, task_json, failed_at, reason)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(job.run_id, job.board_id, job.task_id, JSON.stringify(task), at, failure.reason);
    return settle(job.run_id, { state, result, reason: failure.reason, confirmedStopped }, at);
  }

  function startFailureWrite(runId) {
    return db.prepare(`
      UPDATE board_dispatch_failures AS failure SET write_started_at = ?
      WHERE run_id = ? AND write_started_at IS NULL AND reported_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM board_dispatch_failures AS earlier
          WHERE earlier.board_id = failure.board_id AND earlier.task_id = failure.task_id
            AND earlier.rowid < failure.rowid AND earlier.reported_at IS NULL)
    `).run(now(), runId).changes === 1;
  }

  function fail(runId, failure, details) {
    return writeAt(at => {
      const job = findRun(runId);
      if (job && ["reserved", "launching", "running"].includes(job.state)
          && (!details?.expectedState || job.state === details.expectedState)) return recordFailure(job, failure, at, details);
      return job;
    });
  }

  function releaseStopped(runId, state, reason, at) {
    const claim = getClaim(runId);
    const previous = claim?.previous_run_id ? getClaim(claim.previous_run_id) : null;
    const previousReason = previous ? JSON.parse(previous.result_json).reason : reason;
    db.prepare("UPDATE board_dispatch_claims SET stopped_at = ? WHERE run_id = ?").run(at, runId);
    db.prepare(`
      UPDATE board_dispatches
      SET state = ?, run_id = ?, payload_json = NULL, start_day = ?, reserved_at = NULL, pid = NULL,
        started_at = ?, finished_at = ?, result_json = ?, reason = ?
      WHERE run_id = ? AND state = ?
    `).run(previous ? "retry_pending" : "queued", previous?.run_id ?? null, previous?.start_day ?? null,
      previous?.started_at ?? null, previous?.stopped_at ?? null, previous?.result_json ?? null, previousReason, runId, state);
  }

  function release(runId, state, reason) {
    writeAt(at => {
      if (findRun(runId)?.state === state) releaseStopped(runId, state, reason, at);
    });
  }

  function recover(isAlive, { machine: observer = machine } = {}) {
    writeAt(at => {
      const jobs = db.prepare("SELECT * FROM board_dispatches WHERE state IN ('reserved', 'launching', 'running')").all();
      for (const job of jobs) {
        if (job.agent === "juno") continue; // A local PID probe cannot verify a Muse worker.
        const claim = getClaim(job.run_id);
        if (claim && claim.machine !== observer) continue;
        if (at < (claim?.lease_expires_at ?? job.reserved_at + LEASE_MS)) continue;
        const workerPid = claim?.worker_pid ?? job.pid;
        const harnessPid = claim?.harness_pid;
        if (workerPid != null && isAlive(workerPid) !== false) continue;
        if (harnessPid != null) {
          const workerPath = JSON.parse(job.payload_json)?.worker?.workerPath;
          if (isAlive(harnessPid, { harness: true, workerPath }) !== false) continue;
        }
        if (job.state !== "running") {
          if (workerPid != null && claim) {
            recordFailure(job, { kind: "worker_unavailable", reason: "The worker exited before accepting the task prompt." }, at);
          } else {
            // An unregistered reservation cannot pass beginLocal after this transaction.
            releaseStopped(job.run_id, job.state, job.state === "reserved" ? "recovered_reservation" : "recovered_launch", at);
          }
          continue;
        }
        if (workerPid == null) continue;
        const checkedHarness = harnessPid != null;
        recordFailure(job, {
          kind: checkedHarness ? "transient" : "worker_interrupted",
          reason: checkedHarness
            ? "The worker and its harness exited without a completion receipt."
            : "The worker exited without a completion receipt. Its harness exit could not be verified.",
        }, at, { interrupted: true, confirmedStopped: checkedHarness });
      }
    });
  }

  return {
    get, findRun, getClaim, enqueue, setReason, authorize, noteLaunched, beginLocal, heartbeat, recordStart, recordExternalAction,
    finish, fail, release, recover,
    listFailures: boardId => db.prepare("SELECT * FROM board_dispatch_failures WHERE board_id = ? ORDER BY rowid").all(boardId),
    startFailureWrite,
    acknowledgeFailureWrite: runId => db.prepare("UPDATE board_dispatch_failures SET reported_at = ? WHERE run_id = ?").run(now(), runId),
    list: boardId => db.prepare("SELECT * FROM board_dispatches WHERE board_id = ? ORDER BY task_id").all(boardId),
    starts: () => countStarts(chicagoDay(now())),
    slotsUsed: () => countSlots(chicagoDay(now())),
  };
}

module.exports = { createDispatchQueue, chicagoDay, DAILY_LIMIT, HEARTBEAT_MS };
