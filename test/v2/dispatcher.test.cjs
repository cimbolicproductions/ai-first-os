"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");
const { createStore } = require("../../lib/v2/store.cjs");
const { createDispatcher } = require("../../lib/v2/dispatcher.cjs");
const { createDispatchQueue, chicagoDay } = require("../../lib/v2/dispatcher-store.cjs");
const { runLocalDispatch } = require("../../lib/v2/dispatcher-worker.cjs");
const { createDaemon } = require("../../lib/v2/daemon.cjs");
const { saveProfile } = require("../../lib/v2/profile.cjs");

const row = (id, overrides = {}) => ({
  id: `P${id}`, title: `Review item ${id}`, assignee: "Gemini", status: "Open", order: id, ...overrides,
});

function fixture(t, tasks, { mode = "live", preflight, launch, isAlive = () => false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-dispatch-test-"));
  const dbPath = path.join(dir, "os.db");
  let at = Date.parse("2026-11-01T05:05:00Z");
  let store;
  let up;
  const checks = [];
  const launches = [];
  const now = () => at;
  const profile = { dispatcher: { mode, models: { antigravity: { modelId: "example-model" } }, junoEnabled: true } };
  function reopen() {
    store?.close();
    store = createStore({ dbPath, now });
    const queue = createDispatchQueue(store.db, now);
    const dispatcher = createDispatcher({
      store, getProfile: () => profile, boardId: "fixture-board",
      readBoard: async () => ({ tasks, limited: false }), now,
      preflight: { check: async details => {
        checks.push(details);
        return preflight ? preflight(details) : { ok: true, workerPath: "fake-worker" };
      } },
      async launchLocal(runId) {
        launches.push(runId);
        if (launch) return launch({ queue, runId, now });
        await runLocalDispatch({ queue, runId, now, pid: 123, runner: async ({ onSpawn }) => {
          onSpawn();
          return { ok: true, exitCode: 0, stdout: "Review delivered." };
        } });
      },
      isAlive,
    });
    up = { dispatcher, queue, store };
    return up;
  }
  reopen();
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { get up() { return up; }, profile, checks, launches, reopen, jump: ms => { at += ms; }, now };
}

test("shadow records eligible rows and skips held, standing, recurring, reference, protected and duplicate rows", async t => {
  const protectedName = ["Rent", "Washers"].join("");
  const tasks = [
    row(1), row(2, { notes: "Hold until approved" }),
    row(3, { notes: "Standing instruction" }), row(4, { flags: "recurring" }),
    row(5, { title: "Reference only" }), row(6, { project: protectedName }),
    row(7, { title: `Review ${protectedName.toLowerCase()}sa` }),
    row(8, { notes: `Discuss ${protectedName.toUpperCase()}` }),
    row(9, { status: "In progress" }), row(10), row(10, { assignee: "Juno" }),
    ...[83, 363, 364, 367].map(id => row(id)), row(12, { assignee: "Juno" }),
  ];
  const f = fixture(t, tasks, { mode: undefined });
  delete f.profile.dispatcher.mode;
  await f.up.dispatcher.tick();
  const state = f.up.dispatcher.status();
  assert.equal(state.mode, "shadow");
  const decisions = Object.fromEntries(state.lastPoll.decisions.map(item => [item.id, item.reason]));
  assert.deepEqual(decisions, {
    P1: "would_dispatch", P2: "held", P3: "standing_or_reference", P4: "standing_or_reference",
    P5: "standing_or_reference", P6: "excluded_project", P7: "excluded_project", P8: "excluded_project",
    P9: "not_open", P10: "duplicate_id", P12: "would_dispatch", P83: "standing_or_reference",
    P363: "standing_or_reference", P364: "standing_or_reference", P367: "standing_or_reference",
  });
  assert.deepEqual(state.jobs, []);
  assert.equal(state.starts, 0);
  assert.equal(f.checks.length, 0);
  assert.equal(f.launches.length, 0);
  assert.deepEqual(f.reopen().dispatcher.status().lastPoll, state.lastPoll);
});

test("preflight must pass before one of six Chicago-day starts is consumed", async t => {
  const f = fixture(t, Array.from({ length: 9 }, (_, i) => row(i + 1)), {
    preflight: ({ taskId }) => taskId === "P1" ? { ok: false, code: "AUTH_REQUIRED" } : { ok: true, workerPath: "fake" },
  });
  await f.up.dispatcher.tick();
  assert.equal(f.up.dispatcher.status().starts, 6);
  assert.equal(f.launches.length, 6);
  assert.equal(f.up.dispatcher.status().jobs.find(job => job.task_id === "P1").reason, "AUTH_REQUIRED");

  // The fall-back day has 25 hours. After 24 hours Chicago still has the same date.
  f.jump(24 * 60 * 60 * 1000);
  await f.reopen().dispatcher.tick();
  assert.equal(f.launches.length, 6);
  f.jump(60 * 60 * 1000);
  await f.up.dispatcher.tick();
  assert.equal(f.launches.length, 8);
  assert.equal(f.up.dispatcher.status().starts, 2);
});

test("Gemini uses Antigravity and Juno records an idempotent acceptance and result", async t => {
  const f = fixture(t, [row(20), row(21, { assignee: "Juno" })]);
  await f.up.dispatcher.tick();
  const gemini = f.up.dispatcher.status().jobs.find(job => job.task_id === "P20");
  assert.equal(f.checks[0].provider, "antigravity");
  assert.equal(gemini.state, "finished");
  assert.equal(gemini.started_at, f.now());
  assert.equal(gemini.finished_at, f.now());
  assert.match(gemini.result_json, /Review delivered/);
  assert.deepEqual(f.up.dispatcher.junoWork().queued, ["P21"]);

  const requestId = randomUUID();
  const accepted = await f.up.dispatcher.acceptJuno("P21", requestId);
  assert.equal(accepted.startedAt, f.now());
  assert.match(accepted.task.title, /21/);
  const { dispatcher } = f.reopen();
  assert.deepEqual(await dispatcher.acceptJuno("P21", requestId), accepted);
  assert.deepEqual(dispatcher.junoWork().running, [accepted]);
  const finished = dispatcher.finishJuno(requestId, "Juno returned the result.");
  assert.equal(finished.finishedAt, f.now());
  assert.deepEqual(dispatcher.finishJuno(requestId, "A retry must preserve the result."), finished);
  assert.equal(dispatcher.status().starts, 2);
});

test("unavailable recipients stay queued across restarts and multi-day sleep, with fresh eligibility before launch", async t => {
  let available = false;
  const tasks = [row(30), row(31, { assignee: "Juno" }), row(32)];
  const f = fixture(t, tasks, { preflight: () => available ? { ok: true, workerPath: "fake" } : { ok: false, code: "CLI_UNAVAILABLE" } });
  await f.up.dispatcher.tick();
  assert.equal(f.up.dispatcher.status().starts, 0);
  f.jump(72 * 60 * 60 * 1000);
  const { dispatcher } = f.reopen();
  assert.equal(dispatcher.status().jobs.filter(job => job.state === "queued").length, 3);
  available = true;
  tasks[2].notes = "Do not start";
  await dispatcher.tick();
  assert.equal(f.launches.length, 1);
  assert.deepEqual(dispatcher.junoWork().queued, ["P31"]);
  assert.equal((await dispatcher.acceptJuno("P31", randomUUID())).startedAt, f.now());
});

test("crash recovery retries an unstarted reservation and preserves live, finished, and interrupted work", async t => {
  const f = fixture(t, [row(40), row(41), row(42), row(43)], {
    isAlive: pid => pid === 456,
    launch({ queue, runId, now }) {
      const job = queue.findRun(runId);
      if (job.task_id !== "P40") {
        assert.ok(queue.beginLocal(runId, job.task_id === "P43" ? 456 : 123, chicagoDay(now())));
        queue.recordStart(runId);
      }
      if (job.task_id === "P42") queue.finish(runId, { ok: true, text: "Persisted" });
    },
  });
  await f.up.dispatcher.tick();
  assert.equal(f.launches.length, 4);
  const originalRun = f.up.dispatcher.status().jobs.find(job => job.task_id === "P40").run_id;
  f.jump(10 * 60 * 1000);
  const { dispatcher, queue } = f.reopen();
  await dispatcher.tick();
  assert.equal(f.launches.length, 5);
  const byId = Object.fromEntries(dispatcher.status().jobs.map(job => [job.task_id, job]));
  assert.notEqual(byId.P40.run_id, originalRun);
  assert.equal(queue.beginLocal(originalRun, 123, chicagoDay(f.now())), null);
  assert.equal(byId.P41.state, "interrupted");
  assert.notEqual(byId.P41.started_at, null);
  assert.equal(byId.P41.finished_at, null);
  assert.equal(byId.P42.state, "finished");
  assert.equal(byId.P42.result_json, '{"ok":true,"text":"Persisted"}');
  assert.equal(byId.P43.state, "running");
  assert.equal(queue.finish(byId.P43.run_id, { ok: true }).state, "finished");
});

test("a restriction added during local preflight prevents the automatic start", async t => {
  const tasks = [row(45)];
  const f = fixture(t, tasks, {
    preflight() {
      tasks[0] = { ...tasks[0], notes: "Do not auto-wake" };
      return { ok: true, workerPath: "fake" };
    },
  });
  await f.up.dispatcher.tick();
  assert.equal(f.up.dispatcher.status().starts, 0);
  assert.equal(f.up.dispatcher.status().jobs[0].reason, "held");
  assert.deepEqual(f.launches, []);
});

test("daemon polls without a wake and only the Muse connector can accept and finish a Juno row", async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-dispatch-daemon-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  saveProfile({
    connectors: { muse: { enabled: true }, sheetsSync: { boardId: "fixture-board" } },
    dispatcher: { mode: "live", junoEnabled: true },
  }, { profileDir });
  const board = [
    ["ID", "Latest note", "Status", "Task", "To", "Order", "Project", "Notes", "Held", "Type"],
    ["P46", "", "Open", "Check quality", "Juno", "1"],
    ["P47", "", "Open", "Review releases", "Juno", "2", "", "", "TRUE"],
    ["P48", "", "Open", "Review policies", "Juno", "3", "", "", "", "Reference"],
    ["P49", "", "Open", "Review reports", "Juno", "4", "", ["rent", "washerssa"].join("")],
  ];
  let reads = 0;
  const museToken = "fixture-muse-token";
  const daemon = createDaemon({
    profileDir, dispatcherPollMs: 20,
    vault: {
      get: key => ({ AIOS_V2_CONNECTOR_MUSE: museToken, AIOS_V2_PHONE_TOKEN: "fixture-phone-token" })[key],
      set: () => assert.fail("Unexpected secret write"),
    },
    listModelsFn: async () => [],
    callGoogleDrive: async (tool, args) => {
      if (tool === "get_spreadsheet_metadata") return { sheets: [{ properties: {
        title: "Tasks", gridProperties: { rowCount: board.length, columnCount: board[0].length },
      } }] };
      assert.equal(tool, "get_spreadsheet_range");
      assert.equal(args.range, "A1:J5");
      reads++;
      return { values: board };
    },
    preflight: { check: () => assert.fail("Juno accepts directly without running a local CLI") },
  });
  const { url } = await daemon.start({ port: 0 });
  try {
    for (let i = 0; i < 50 && reads < 2; i++) await wait(20);
    assert.ok(reads >= 2, "The polling timer should run repeatedly without a wake");
    const route = `${url}/api/v2/intake/dispatcher/juno`;
    const post = async (action, body, token = museToken) => fetch(`${route}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal((await post("queue", {}, "fixture-phone-token")).status, 403);
    assert.deepEqual(await (await post("queue", {})).json(), { queued: ["P46"], running: [] });
    const requestId = randomUUID();
    assert.equal((await post("start", { taskId: "P49", requestId })).status, 409);
    const receipt = await (await post("start", { taskId: "P46", requestId })).json();
    assert.equal(receipt.task.id, "P46");
    assert.ok(receipt.startedAt);
    const finish = await (await post("finish", { requestId, result: "Review finished." })).json();
    assert.ok(finish.finishedAt >= receipt.startedAt);
    assert.equal(finish.result, "Review finished.");
  } finally {
    await daemon.stop();
  }
});

test("Juno and local workers share the same cap, and racing Juno accepts produce one receipt", async t => {
  const f = fixture(t, [
    ...Array.from({ length: 5 }, (_, i) => row(i + 50)),
    row(55, { assignee: "Juno" }), row(56, { assignee: "Juno" }),
  ]);
  await f.up.dispatcher.tick();
  const attempts = await Promise.allSettled([
    f.up.dispatcher.acceptJuno("P55", randomUUID()),
    f.up.dispatcher.acceptJuno("P56", randomUUID()),
  ]);
  assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
  assert.equal(attempts.find(attempt => attempt.status === "rejected").reason.code, "DISPATCH_CONFLICT");
  assert.equal(f.up.dispatcher.status().starts, 6);
  assert.equal(f.up.dispatcher.junoWork().queued.length, 1);
});
