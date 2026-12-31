"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const { createBoardWakeBridge } = require("../../lib/v2/board-wake.cjs");
const { createDaemon } = require("../../lib/v2/daemon.cjs");
const { saveProfile } = require("../../lib/v2/profile.cjs");

function bridgeFixture(t, { waiting = 0, startFailure = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aios-board-wake-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const queueDir = path.join(root, "queue");
  const stateDir = path.join(root, "state");
  const logPath = path.join(root, "watcher.log");
  const watcherConfigPath = path.join(root, "watcher.json");
  const taskName = "Example wake watcher";
  fs.mkdirSync(queueDir);
  fs.mkdirSync(stateDir);
  for (let i = 1; i <= waiting; i++) {
    fs.writeFileSync(path.join(queueDir, "20000101T000000000Z-P" + i + ".wake"), "P" + i);
  }
  const started = [];
  const bridge = createBoardWakeBridge({ queueDir, stateDir, logPath, taskName, watcherConfigPath }, {
    platform: "win32",
    beforeWake: () => ({ ok: true }),
    isProcessAlive: pid => pid === 123,
    pollMs: 2,
    timeoutMs: 200,
    async startWatcher(name) {
      started.push(name);
      if (startFailure) {
        fs.writeFileSync(logPath, new Date().toISOString() + " CONTROLLER STOPPED: board connection unavailable\n");
        return;
      }
      fs.writeFileSync(path.join(stateDir, "watcher.pid.json"), '{"pid":123}');
      fs.writeFileSync(logPath, new Date().toISOString() + " P86 controller started; fixture\n");
      if (waiting) fs.unlinkSync(path.join(queueDir, "20000101T000000000Z-P1.wake"));
    },
  });
  return { root, queueDir, stateDir, taskName, watcherConfigPath, bridge, started };
}

test("Resume clears the stop marker and confirms the same watcher freed a full slot", async t => {
  const { bridge, stateDir, taskName, started } = bridgeFixture(t, { waiting: 5 });
  const marker = path.join(stateDir, "stop.request");
  fs.writeFileSync(marker, "");
  assert.deepEqual(bridge.getStatus(), {
    state: "paused", waiting: 5, capacity: 5, rowIds: ["P1", "P2", "P3", "P4", "P5"],
    agents: ["Claude", "Codex"], models: [], lastError: null,
  });
  const resuming = bridge.resume();
  assert.equal(bridge.resume(), resuming);
  const status = await resuming;
  assert.equal(status.state, "running");
  assert.equal(status.waiting, 4);
  assert.deepEqual(started, [taskName]);
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await bridge.dispatch({ taskId: "P50", agent: "Claude", requestId: randomUUID() },
    async () => ({ assignee: "Claude" }))).result, "QUEUED");
});

test("Resume reports an actual watcher failure instead of scheduler acceptance", async t => {
  const { bridge } = bridgeFixture(t, { startFailure: true });
  await assert.rejects(bridge.resume(), { code: "WAKE_START_FAILED", message: /board connection unavailable/ });
  assert.equal(bridge.getStatus().state, "paused");
});

test("Wake status shows the configured models only for the matching watcher", t => {
  const { root, queueDir, stateDir, taskName } = bridgeFixture(t);
  const watcherConfigPath = path.join(root, "watcher.json");
  const bridge = createBoardWakeBridge({
    queueDir, stateDir, logPath: path.join(root, "watcher.log"), taskName, watcherConfigPath,
  }, { platform: "win32" });
  const watcher = { queueDir, stateDir, policy: { workerModels: {
    Claude: { model: "claude-opus-example", effort: "xhigh" },
    Codex: { model: "gpt-sol-example", reasoningEffort: "ultra" },
  } }, privateValue: "must not leave the config" };
  fs.writeFileSync(watcherConfigPath, JSON.stringify(watcher));
  assert.deepEqual(bridge.getStatus().models, [
    { agent: "Claude", modelId: "claude-opus-example", effort: "xhigh" },
    { agent: "Codex", modelId: "gpt-sol-example", effort: "ultra" },
  ]);
  assert.doesNotMatch(JSON.stringify(bridge.getStatus()), /must not leave the config/);
  fs.writeFileSync(watcherConfigPath, JSON.stringify({ ...watcher, queueDir: root }));
  assert.deepEqual(bridge.getStatus().models, []);
});

test("Only one compatible wake is written for a retried Start request", async t => {
  const { bridge, queueDir } = bridgeFixture(t);
  const request = { taskId: "P17", agent: "Claude", requestId: randomUUID() };
  const task = async () => ({ assignee: "Claude" });
  const [first, retry] = await Promise.all([bridge.dispatch(request, task), bridge.dispatch(request, task)]);
  assert.deepEqual(first, retry);
  assert.equal(first.result, "QUEUED");
  const [filename] = fs.readdirSync(queueDir);
  assert.deepEqual(fs.readdirSync(queueDir), [filename]);
  assert.match(filename, /^\d{8}T\d{9}Z-P17\.wake$/);
  assert.equal(fs.readFileSync(path.join(queueDir, filename), "utf8"), "P17");
  await assert.rejects(bridge.dispatch({ ...request, requestId: randomUUID() }, task), { code: "WAKE_ALREADY_WAITING" });
  fs.unlinkSync(path.join(queueDir, filename));
  assert.deepEqual(await bridge.dispatch(request, task), first);
  assert.deepEqual(fs.readdirSync(queueDir), []);
});

test("A failed route, changed owner, or full queue publishes no wake", async t => {
  const { bridge, queueDir } = bridgeFixture(t, { waiting: 5 });
  const request = { taskId: "P17", agent: "Claude", requestId: randomUUID() };
  assert.throws(() => bridge.dispatch({ ...request, agent: "Gemini" }, () => assert.fail("Unexpected read")), {
    code: "WAKE_AGENT_UNAVAILABLE",
  });
  await assert.rejects(bridge.dispatch(request, async () => ({ assignee: "Codex" })), { code: "WAKE_OWNER_MISMATCH" });
  await assert.rejects(bridge.dispatch(request, async () => ({ assignee: "Claude" })), { code: "WAKE_QUEUE_FULL" });
  assert.equal(fs.readdirSync(queueDir).length, 5);
});

test("Desktop Board checks the watcher's model before publishing a wake or resuming queued work", async t => {
  const { root, bridge, queueDir, stateDir, watcherConfigPath, started, taskName } = bridgeFixture(t);
  const profileDir = path.join(root, "profile");
  saveProfile({
    projectRoots: [],
    projects: [{ name: "Example project", path: root, aliases: ["Example"] }],
    connectors: { sheetsSync: { boardId: "test-board", enabled: false } },
  }, { profileDir });
  const columns = {
    "A1:E1": [["ID", "Task", "To", "Status", "Project"]],
    "A2:D4": [
      ["P17", "Example change", "Claude", "Open"],
      ["P20", "Already done", "Codex", "Done"],
      ["P23", "Approval required", "Juno", "Waiting on Dom"],
    ],
    "A2:E4": [
      ["P17", "Example change", "Claude", "Open", ""],
      ["P20", "Already done", "Codex", "Done", "Archive"],
      ["P23", "Approval required", "Juno", "Waiting on Dom", "Owner projects"],
    ],
  };
  let signedIn = false;
  const daemon = createDaemon({
    profileDir,
    dbPath: ":memory:",
    wakeBridge: bridge,
    vault: { get: () => "phone-test-token", set() {} },
    detect: () => [],
    preflight: { check(input) {
      assert.deepEqual(input, { provider: "claude", taskId: "P17", modelId: "claude-opus-fixture", effort: "xhigh" });
      return signedIn ? { ok: true } : { ok: false, code: "AUTH_REQUIRED", message: "Sign in to Claude." };
    } },
    async callGoogleDrive(tool, args) {
      assert.equal(args.spreadsheet_id, "test-board");
      if (tool === "get_spreadsheet_metadata") {
        return { sheets: [{ properties: { title: "Tasks", gridProperties: { rowCount: 4, columnCount: 5 } } }] };
      }
      assert.ok(Object.hasOwn(columns, args.range));
      return { values: columns[args.range] };
    },
  });
  const { url } = await daemon.start({ port: 0 });
  t.after(() => daemon.stop());
  const endpoint = url + "/api/v2/board";
  const rows = await (await fetch(endpoint)).json();
  assert.deepEqual(rows.tasks, [
    { id: "P17", title: "Example change", assignee: "Claude", status: "Open", project: "Example project" },
    { id: "P23", title: "Approval required", assignee: "Juno", status: "Waiting on Dom", project: "Owner projects" },
  ]);
  const post = (taskId, headers = {}) => fetch(endpoint + "/wake", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ taskId, agent: "Claude", requestId: randomUUID() }),
  });
  assert.equal((await post("P17", { authorization: "Bearer phone-test-token" })).status, 403);
  assert.equal((await post("P17", { origin: "https://another.example" })).status, 403);
  assert.equal((await (await post("P20")).json()).code, "WAKE_TASK_UNAVAILABLE");
  assert.equal((await (await post("P17")).json()).code, "WAKE_MODEL_UNVERIFIED");
  fs.writeFileSync(watcherConfigPath, JSON.stringify({ queueDir, stateDir, policy: { workerModels: {
    Claude: { model: "claude-opus-fixture", effort: "xhigh" },
  } } }));
  assert.equal((await (await post("P17")).json()).code, "AUTH_REQUIRED");
  assert.deepEqual(fs.readdirSync(queueDir), []);
  signedIn = true;
  assert.equal((await (await post("P17")).json()).result, "QUEUED");
  assert.equal(fs.readdirSync(queueDir).length, 1);

  const marker = path.join(stateDir, "stop.request");
  fs.writeFileSync(marker, "");
  const resume = () => fetch(endpoint + "/wake/resume", { method: "POST" }).then(res => res.json());
  signedIn = false;
  assert.equal((await resume()).code, "AUTH_REQUIRED");
  assert.deepEqual(started, []);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.readdirSync(queueDir).length, 1);
  signedIn = true;
  assert.equal((await resume()).queue.state, "running");
  assert.deepEqual(started, [taskName]);
});

test("Wake publication rejects model settings changed during preflight", async t => {
  const { bridge, queueDir, stateDir, watcherConfigPath } = bridgeFixture(t);
  const configure = model => fs.writeFileSync(watcherConfigPath, JSON.stringify({ queueDir, stateDir, policy: {
    workerModels: { Claude: { model, effort: "xhigh" } },
  } }));
  configure("claude-opus-example");
  const request = { taskId: "P17", agent: "Claude", requestId: randomUUID() };
  await assert.rejects(bridge.dispatch(request, async () => ({ assignee: "Claude" }), () => {
    configure("claude-sonnet-example");
    return { ok: true };
  }), { code: "WAKE_QUEUE_CHANGED" });
  assert.deepEqual(fs.readdirSync(queueDir), []);
});
