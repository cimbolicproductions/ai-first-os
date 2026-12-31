"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createStore } = require("../../lib/v2/store.cjs");
const { createPipeline } = require("../../lib/v2/pipeline.cjs");
const { createBoardWakeBridge } = require("../../lib/v2/board-wake.cjs");
const { createPreflight, resolveCliCandidates } = require("../../lib/v2/preflight.cjs");
const { seedBaselineModels, resolveModelForProvider } = require("../../lib/v2/model-catalog.cjs");

const codexModel = "gpt-6.2-sol";
const desktop = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_example\\app\\resources\\codex.exe";
const global = "C:\\Tools\\npm\\codex.cmd";

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aios-preflight-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("CLI resolution compares installed versions and favors the newer registered WindowsApps Codex", async () => {
  const versions = new Map([[global, "codex-cli 0.147.0"], [desktop, "codex-cli 0.180.0-alpha.5.1"]]);
  const dependencies = {
    platform: "win32",
    locateCandidates: () => [global],
    locateDesktop: () => [desktop],
    readVersion: async binary => versions.get(binary),
  };
  assert.deepEqual(await resolveCliCandidates({ provider: "codex" }, dependencies), [
    { workerPath: desktop, version: "0.180.0-alpha.5.1" }, { workerPath: global, version: "0.147.0" },
  ]);
  versions.set(desktop, null);
  assert.deepEqual(await resolveCliCandidates({ provider: "codex" }, dependencies),
    [{ workerPath: global, version: "0.147.0" }]);
  assert.deepEqual(await resolveCliCandidates({ provider: "codex" }, { ...dependencies, platform: "linux",
    locateDesktop: () => assert.fail("Non-Windows hosts never discover WindowsApps"),
  }), [{ workerPath: global, version: "0.147.0" }]);
  assert.deepEqual(await resolveCliCandidates({ provider: "codex", workerPath: global }, {
    ...dependencies, locateDesktop: () => assert.fail("An explicit path must take precedence"),
    locateCandidates: () => assert.fail("An explicit path must take precedence"),
  }), [{ workerPath: global, version: "0.147.0" }]);
});

test("Claude uses the newest installed CLI and rejects a CLI below the metadata minimum", async t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  const candidates = await resolveCliCandidates({ provider: "claude" }, {
    locateCandidates: () => ["global-claude", "native-claude"],
    readVersion: binary => binary === "global-claude" ? "2.1.99 (Claude Code)" : "2.1.320 (Claude Code)",
  });
  assert.deepEqual(candidates[0], { workerPath: "native-claude", version: "2.1.320" });
  const preflight = createPreflight({
    store,
    resolveCli: () => ({ workerPath: "global-claude", version: "2.1.99" }),
    probeAuth: () => assert.fail("An old CLI should be rejected before checking auth"),
  });
  assert.equal((await preflight.check({ provider: "claude", modelId: "claude-opus-5-6" })).code, "CLI_OUTDATED");
});

test("an incompatible newer CLI falls back to an older CLI with the same model and effort", async t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  const checked = [];
  const preflight = createPreflight({ store,
    resolveCli: () => [{ workerPath: desktop, version: "0.180.0" }, { workerPath: global, version: "0.147.0" }],
    probeAuth: () => true,
    probeModel({ workerPath, modelId, effort }) {
      checked.push({ workerPath, modelId, effort });
      return workerPath === global;
    },
  });
  assert.equal((await preflight.check({ provider: "codex", modelId: codexModel, effort: "xhigh" })).workerPath, global);
  assert.deepEqual(checked, [desktop, global].map(workerPath => ({ workerPath, modelId: codexModel, effort: "xhigh" })));
});

test("automatic Gemini dispatch requires the worker isolation flags before sign-in and model checks", async t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  let help = "agy --help --no-server";
  const calls = [];
  const preflight = createPreflight({
    store,
    resolveCli: () => ({ workerPath: "fixture-agy", version: "1.5.31" }),
    async command(provider, workerPath, args) {
      assert.equal(provider, "antigravity");
      assert.equal(workerPath, "fixture-agy");
      assert.deepEqual(args, ["--help"]);
      calls.push("help");
      return { code: 0, stdout: help };
    },
    probeAuth() { calls.push("auth"); return true; },
    probeModel() { calls.push("model"); return true; },
  });
  const request = { provider: "antigravity", modelId: "fixture-model", blockConnectors: true };
  assert.equal((await preflight.check(request)).code, "CLI_UNSUPPORTED");
  assert.deepEqual(calls, ["help"]);
  help += " --settings";
  assert.equal((await preflight.check(request)).ok, true);
  assert.deepEqual(calls, ["help", "help", "auth", "model"]);
});

test("auth failure blocks the pipeline and wake starts, notifies once across store reopen, and recovers", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aios-preflight-"));
  const dbPath = path.join(root, "preflight.db");
  let store = createStore({ dbPath });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let signedIn = false;
  let executions = 0;
  const notices = [];
  const makePreflight = () => createPreflight({
    store,
    resolveCli: async () => ({ workerPath: desktop, version: "0.180.0" }),
    probeAuth: async () => signedIn,
    probeModel: async () => true,
    notify: event => notices.push(event),
  });
  let preflight = makePreflight();
  const pipeline = createPipeline({
    store, getProfile: () => ({}), profileDir: root,
    runsDir: path.join(root, "runs"), worktreesDir: path.join(root, "trees"),
    detect: () => [{ id: "codex", label: "Codex", installed: true, headless: true, signedIn: false }],
    preflight,
    async runner(options) {
      executions++;
      assert.equal(options.workerPath, desktop);
      assert.equal(options.model, codexModel);
      return { ok: true, structured: { status: "answer", answer: "Ready." } };
    },
  });
  const task = store.createTask({ title: "Question", text: "Say hello" });
  assert.equal((await pipeline.processTask(task.id)).status, "waiting_auth");
  assert.equal(executions, 0);
  assert.equal(store.getQuota("codex").status, "auth_expired");

  const queueDir = fs.mkdtempSync(path.join(root, "queue-"));
  const bridge = createBoardWakeBridge({ queueDir, stateDir: root, logPath: path.join(root, "watcher.log"), taskName: "fixture" }, {
    platform: "win32",
    beforeWake: ({ taskId }) => preflight.check({ taskId, provider: "codex", modelId: codexModel, effort: "xhigh" }),
  });
  const wake = () => bridge.dispatch({ taskId: "P1", agent: "Codex", requestId: randomUUID() },
    async () => ({ assignee: "Codex" }));
  await assert.rejects(wake(), { code: "AUTH_REQUIRED" });
  store.close();
  store = createStore({ dbPath });
  preflight = makePreflight();
  await assert.rejects(wake(), { code: "AUTH_REQUIRED" });
  assert.deepEqual(fs.readdirSync(queueDir), []);
  assert.deepEqual(notices.map(event => event.provider), ["codex"]);

  signedIn = true;
  assert.equal((await wake()).result, "QUEUED");
  assert.equal(fs.readdirSync(queueDir).length, 1);
  assert.equal(store.getQuota("codex").status, "available");
  assert.equal(notices.length, 1);
});

test("a newer auth failure survives a stale success and does not emit another notice", async t => {
  const store = createStore({ dbPath: ":memory:", now: () => 100 });
  t.after(() => store.close());
  const notices = [];
  const modelStarted = Promise.withResolvers();
  const modelResult = Promise.withResolvers();
  const request = { provider: "codex", modelId: codexModel, effort: "xhigh" };
  const preflight = createPreflight({ store,
    resolveCli: () => ({ workerPath: desktop, version: "0.180.0" }),
    probeAuth: () => true,
    probeModel() { modelStarted.resolve(); return modelResult.promise; },
    notify: event => notices.push(event),
  });
  await preflight.blockAuth(request);
  const checking = preflight.check(request);
  await modelStarted.promise;
  await preflight.blockAuth(request);
  modelResult.resolve(true);
  assert.equal((await checking).code, "AUTH_REQUIRED");
  assert.equal(store.getQuota("codex").status, "auth_expired");
  assert.equal(notices.length, 1);
  const ready = await preflight.check(request);
  assert.equal(ready.ok, true);
  await preflight.blockAuth(request);
  assert.equal(ready.confirm().code, "AUTH_REQUIRED");
  assert.equal(notices.length, 2);
});

test("a successful pipeline preflight passes the exact model, effort, and resolved path to the runner", async t => {
  const root = tempDir(t);
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  const order = [];
  const preflight = createPreflight({
    store,
    resolveCli: async ({ workerPath }) => {
      order.push("resolve");
      assert.equal(workerPath, desktop);
      return { workerPath, version: "0.180.0" };
    },
    probeAuth: async () => { order.push("auth"); return true; },
    probeModel: async ({ modelId, effort }) => { order.push("model"); return modelId === codexModel && effort === "xhigh"; },
  });
  const pipeline = createPipeline({
    store, getProfile: () => ({}), profileDir: root,
    runsDir: path.join(root, "runs"), worktreesDir: path.join(root, "trees"),
    detect: () => [{ id: "codex", label: "Codex", installed: true, headless: true, signedIn: true, workerPath: desktop }],
    preflight,
    async runner({ model, effort, workerPath }) {
      order.push("run");
      assert.equal(model, codexModel);
      assert.equal(effort, "xhigh");
      assert.equal(workerPath, desktop);
      return { ok: true, structured: { status: "answer", answer: "Ready." } };
    },
  });
  const task = store.createTask({ title: "Question", text: "Say hello" });
  assert.equal((await pipeline.processTask(task.id)).status, "done");
  assert.deepEqual(order, ["resolve", "auth", "model", "run"]);
});

test("an unavailable configured model is rejected without probing a weaker substitute", async t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  const checked = [];
  const preflight = createPreflight({
    store,
    resolveCli: async () => ({ workerPath: desktop, version: "0.180.0" }),
    probeAuth: async () => true,
    probeModel: async ({ modelId }) => {
      checked.push(modelId);
      return modelId === "gpt-5.6-luna";
    },
  });
  const result = await preflight.check({ provider: "codex", modelId: codexModel, effort: "xhigh" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "MODEL_UNSUPPORTED");
  assert.deepEqual(checked, [codexModel]);
  assert.equal(store.getQuota("codex").status, "available");
});

test("an unsupported workhorse cannot silently fall back to a balanced runner", async t => {
  const root = tempDir(t);
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  const models = [];
  const preflight = createPreflight({
    store, resolveCli: () => ({ workerPath: "claude", version: "2.1.358" }),
    probeAuth: () => true,
    probeModel: ({ modelId }) => { models.push(modelId); return false; },
  });
  const pipeline = createPipeline({
    store, getProfile: () => ({ models: { overrides: { codex: "gpt-5.6-luna" } } }), profileDir: root,
    runsDir: path.join(root, "runs"), worktreesDir: path.join(root, "trees"),
    detect: () => ["claude", "codex"].map(id => ({ id, label: id, installed: true, headless: true })),
    preflight, runner: () => assert.fail("Preflight should reject the workhorse and prevent a tier downgrade"),
  });
  const task = store.createTask({ text: "Plan a change", stage: "planning" });
  assert.equal((await pipeline.processTask(task.id)).status, "failed");
  assert.match(store.getTask(task.id).errorText, /claude-opus-5-6/);
  assert.deepEqual(models, ["claude-opus-5-6"]);
});

test("the seed replaces the old automatic Claude choice and preserves explicit pins", t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  store.upsertModel({ provider: "claude", modelId: "claude-opus-5-5", tier: "workhorse", isDefault: true });
  seedBaselineModels(store);
  const claude = resolveModelForProvider({ store, provider: "claude" });
  const codex = resolveModelForProvider({ store, provider: "codex" });
  assert.deepEqual([claude.modelId, claude.effort, codex.modelId, codex.effort],
    ["claude-opus-5-6", "xhigh", codexModel, "xhigh"]);
  const overrides = { claude: "claude-opus-5-5", codex: "gpt-5.6-luna" };
  const profile = { models: { overrides } };
  assert.equal(resolveModelForProvider({ store, provider: "claude", profile }).modelId, overrides.claude);
  assert.equal(resolveModelForProvider({ store, provider: "codex", profile }).modelId, overrides.codex);
});

test("Claude probes expiry and resolves the model picker alias without sending a prompt", async t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  const now = () => Date.UTC(2026, 11, 31);
  let expired = true;
  let resolvedModel = "claude-opus-5-5";
  let supportedEffortLevels;
  const request = { provider: "claude", modelId: "claude-opus-5-6", effort: "xhigh" };
  const preflight = createPreflight({
    store, now,
    resolveCli: () => ({ workerPath: "claude", version: "2.1.358" }),
    command(provider, binary, args, stdin) {
      assert.equal(provider, "claude");
      assert.equal(binary, "claude");
      if (args[0] === "auth") {
        assert.deepEqual(args, ["auth", "status"]);
        const loginExpiresAt = new Date(now() + (expired ? -1000 : 1000)).toISOString();
        return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", loginExpiresAt }) };
      }
      assert.equal(expired, false);
      const message = JSON.parse(stdin);
      assert.equal(message.type, "control_request");
      assert.deepEqual(message.request, { subtype: "initialize" });
      return { code: 0, stdout: JSON.stringify({
        type: "control_response", response: {
          request_id: message.request_id, subtype: "success",
          response: { models: [{ value: "opus", resolvedModel, supportedEffortLevels }] },
        },
      }) };
    },
  });
  assert.equal((await preflight.check(request)).code, "AUTH_REQUIRED");
  expired = false;
  assert.equal((await preflight.check(request)).code, "MODEL_UNSUPPORTED");
  assert.equal(store.getQuota("claude").status, "available");
  resolvedModel = request.modelId;
  assert.equal((await preflight.check(request)).code, "MODEL_UNSUPPORTED");
  supportedEffortLevels = ["xhigh"];
  assert.equal((await preflight.check(request)).ok, true);
});

test("Antigravity verifies model listings with space-aligned columns", async t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  const preflight = createPreflight({ store,
    resolveCli: () => ({ workerPath: "agy", version: "1.2.3" }),
    command: () => ({ code: 0, stdout: "gemini-4-neon-high  Gemini Neon (High)", stderr: "" }),
  });
  assert.equal((await preflight.check({ provider: "antigravity", modelId: "gemini-4-neon-high" })).ok, true);
});

test("Codex rejects a revoked session before model lookup and verifies exact model and effort across pages", async t => {
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  let revoked = true;
  let closed = 0;
  const methods = [];
  const preflight = createPreflight({ store, resolveCli: () => ({ workerPath: desktop, version: "0.180.0" }),
    openCodex(binary) {
      assert.equal(binary, desktop);
      return {
        close() { closed++; },
        async request(method, params) {
          methods.push(method);
          if (method === "account/read") return { account: { type: "chatgpt" } };
          if (method === "account/rateLimits/read") {
            if (revoked) throw Object.assign(new Error(), { rpcMessage: "401 Unauthorized" });
            return {};
          }
          assert.equal(method, "model/list");
          return params.cursor ? {
            data: [{ model: codexModel, supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }] }],
          } : { data: [{ id: codexModel, model: "gpt-5.6-luna" }], nextCursor: "next-page" };
        },
      };
    },
  });
  const request = { provider: "codex", modelId: codexModel, effort: "xhigh" };
  assert.equal((await preflight.check(request)).code, "AUTH_REQUIRED");
  assert.deepEqual(methods, ["account/read", "account/rateLimits/read"]);
  revoked = false;
  assert.equal((await preflight.check(request)).ok, true);
  assert.deepEqual(methods.slice(2), ["account/read", "account/rateLimits/read", "model/list", "model/list"]);
  assert.equal(closed, 2);
  assert.equal((await preflight.check({ ...request, effort: "ultra" })).code, "MODEL_UNSUPPORTED");
});
