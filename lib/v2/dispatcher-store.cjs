"use strict";

const DAILY_LIMIT = 6;
const RESERVATION_MS = 2 * 60 * 1000;
const chicagoDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
});
const chicagoDay = at => chicagoDate.format(at);

function createDispatchQueue(db, now = Date.now) {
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
  `);

  const slots = "start_day = ? OR state IN ('reserved', 'launching')";
  const get = (boardId, taskId) => db.prepare("SELECT * FROM board_dispatches WHERE board_id = ? AND task_id = ?").get(boardId, taskId);
  const findRun = runId => db.prepare("SELECT * FROM board_dispatches WHERE run_id = ?").get(runId);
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

  // Pending local launches count across midnight until they start or release.
  function authorize(boardId, taskId, agent, runId, payload, { accepted = false } = {}) {
    const payloadJson = JSON.stringify(payload);
    return writeAt((at, day) => db.prepare(`
      UPDATE board_dispatches
      SET state = ?, run_id = ?, start_day = ?, reserved_at = ?, started_at = ?, payload_json = ?, reason = NULL
      WHERE board_id = ? AND task_id = ? AND agent = ? AND state = 'queued'
        AND (SELECT count(*) FROM board_dispatches WHERE ${slots}) < ?
      RETURNING *
    `).get(accepted ? "running" : "reserved", runId, day, at, accepted ? at : null,
      payloadJson, boardId, taskId, agent, day, DAILY_LIMIT) || null);
  }

  function beginLocal(runId, pid) {
    return writeAt((at, day) => db.prepare(`
      UPDATE board_dispatches SET state = 'launching', pid = ?
      WHERE run_id = ? AND state = 'reserved' AND start_day = ? AND reserved_at > ?
      RETURNING *
    `).get(pid, runId, day, at - RESERVATION_MS) || null);
  }

  function recordStart(runId) {
    return writeAt((at, day) => db.prepare(`
      UPDATE board_dispatches SET state = 'running', started_at = ?, start_day = ?
      WHERE run_id = ? AND state = 'launching' AND reserved_at > ?
    `).run(at, day, runId, at - RESERVATION_MS).changes === 1);
  }

  function finish(runId, result) {
    db.prepare(`
      UPDATE board_dispatches SET state = 'finished', finished_at = ?, result_json = ?
      WHERE run_id = ? AND state = 'running'
    `).run(now(), JSON.stringify(result), runId);
    return findRun(runId);
  }

  function release(runId, state, reason) {
    db.prepare(`
      UPDATE board_dispatches
      SET state = 'queued', run_id = NULL, payload_json = NULL, start_day = NULL, reserved_at = NULL, pid = NULL, reason = ?
      WHERE run_id = ? AND state = ?
    `).run(reason, runId, state);
  }

  function recover(isAlive) {
    const at = now();
    db.prepare(`
      UPDATE board_dispatches
      SET state = 'queued', run_id = NULL, payload_json = NULL, start_day = NULL, reserved_at = NULL,
          reason = 'recovered_reservation'
      WHERE state = 'reserved' AND (reserved_at <= ? OR start_day != ?)
    `).run(at - RESERVATION_MS, chicagoDay(at));
    const workers = db.prepare(`
      SELECT run_id, pid, state, reserved_at FROM board_dispatches
      WHERE state IN ('launching', 'running') AND pid IS NOT NULL
    `).all();
    for (const worker of workers) {
      if (worker.state === "launching") {
        // The worker cannot hand over the prompt without first recording a start.
        if (worker.reserved_at <= at - RESERVATION_MS || !isAlive(worker.pid)) {
          release(worker.run_id, "launching", "recovered_launch");
        }
      } else if (!isAlive(worker.pid)) {
        db.prepare(`
          UPDATE board_dispatches
          SET state = 'interrupted', reason = 'worker_interrupted', finished_at = ?, result_json = ?
          WHERE run_id = ? AND state = 'running'
        `).run(at, JSON.stringify({ ok: false, failure: "worker_interrupted" }), worker.run_id);
      }
    }
  }

  return {
    get, findRun, enqueue, setReason, authorize, beginLocal, recordStart, finish, release, recover,
    list: boardId => db.prepare("SELECT * FROM board_dispatches WHERE board_id = ? ORDER BY task_id").all(boardId),
    starts: () => db.prepare("SELECT count(*) AS total FROM board_dispatches WHERE start_day = ? AND started_at IS NOT NULL")
      .get(chicagoDay(now())).total,
    slotsUsed: () => db.prepare(`SELECT count(*) AS total FROM board_dispatches WHERE ${slots}`).get(chicagoDay(now())).total,
  };
}

module.exports = { createDispatchQueue, chicagoDay, DAILY_LIMIT };
