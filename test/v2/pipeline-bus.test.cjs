"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStore } = require("../../lib/v2/store.cjs");
const { saveProfile, loadProfile } = require("../../lib/v2/profile.cjs");
const { runGitDefault } = require("../../lib/v2/worktree.cjs");
const { createPipeline } = require("../../lib/v2/pipeline.cjs");
const { HARNESS_SPECS } = require("../../lib/v2/harnesses.cjs");
const { createRunSpace } = require("../../lib/v2/agent-bus.cjs");

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  await runGitDefault(["init", "-b", "main"], { cwd: dir });
  await runGitDefault(["config", "user.name", "Test"], { cwd: dir });
  await runGitDefault(["config", "user.email", "test@localhost"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "index.js"), "module.exports = () => 1;\n", "utf8");
  await runGitDefault(["add", "index.js"], { cwd: dir });
  await runGitDefault(["commit", "-m", "init"], { cwd: dir });
}

function allSignedIn() {
  return HARNESS_SPECS.map(s => ({
    id: s.id, label: s.label, installed: true, headless: true, outdated: false, signedIn: true, free: s.free === true,
  }));
}

test("xhigh planning retries only twice from the saved stage and preserves the final error", async t => {
  const tmp = mkTmp("aios-v2-xhigh-");
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  store.upsertModel({ provider: "codex", modelId: "test-codex-workhorse", tier: "workhorse",
    effortLevels: ["high", "xhigh"], status: "listed", isDefault: true });
  const summary = "Plan the new data format.";
  const task = store.createTask({ text: summary, brief: { summary, complexity: "complex" } });
  const prompts = [];
  const pipeline = createPipeline({
    store, profileDir: tmp, runsDir: path.join(tmp, "runs"), worktreesDir: path.join(tmp, "worktrees"),
    getProfile: () => ({}), detect: () => allSignedIn().filter(agent => agent.id === "codex"),
    runner: async ({ prompt, effort, timeoutMs, maxTimeoutMs, startupTimeoutMs }) => {
      assert.equal(effort, "xhigh");
      assert.deepEqual([timeoutMs, maxTimeoutMs, startupTimeoutMs], [600_000, 1_200_000, 120_000]);
      prompts.push(prompt);
      throw Object.assign(new Error(`Planner attempt ${prompts.length} timed out.`), { code: "AGENT_TIMEOUT" });
    },
  });
  const result = await pipeline.processTask(task.id);
  assert.equal(prompts.length, 3);
  assert.match(prompts[1], /## Worker handoff/);
  assert.match(prompts[2], /Plan the new data format\./);
  assert.equal(result.error, "Planner attempt 3 timed out.");
  assert.equal(store.getTask(task.id).errorText, result.error);
});

test("pipeline failover stops when a worker reports an unconfirmed external action", async t => {
  const tmp = mkTmp("aios-v2-external-");
  const store = createStore({ dbPath: ":memory:" });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  store.upsertModel({ provider: "codex", modelId: "test-codex-workhorse", tier: "workhorse",
    effortLevels: ["high", "xhigh"], status: "listed", isDefault: true });
  const summary = "Verify the project.";
  const task = store.createTask({ text: summary, brief: { summary, complexity: "complex" } });
  let attempts = 0;
  const pipeline = createPipeline({
    store, profileDir: tmp, runsDir: path.join(tmp, "runs"), worktreesDir: path.join(tmp, "worktrees"),
    getProfile: () => ({}), detect: allSignedIn,
    runner: async () => {
      attempts++;
      return { ok: false, externalAction: true, failure: { kind: "timeout", reason: "Approval service acknowledgement timed out." } };
    },
  });
  const result = await pipeline.processTask(task.id);
  assert.equal(attempts, 1);
  assert.equal(result.status, "waiting_user");
  assert.match(result.error, /External action outcome is unconfirmed.*Approval service acknowledgement timed out\./);
  assert.equal(store.getTask(task.id).errorText, result.error);
});

test("full 3-stage critical pipeline: brief -> workhorse plan -> builder clarifies with planner -> workhorse build -> distinct auditor findings -> fix -> clean -> 1-tap ship", async () => {
  const tmp = mkTmp("aios-v2-pipe-");
  try {
    const profileDir = path.join(tmp, ".aios");
    const repo = path.join(tmp, "business-app");
    const vault = path.join(tmp, "Vault");
    fs.mkdirSync(vault, { recursive: true });
    await initRepo(repo);

    saveProfile({
      owner: "Tester",
      vaultPath: vault,
      projectRoots: [tmp],
      projects: [{ name: "business-app", path: repo, stakes: "critical", mergePolicy: "ask" }],
    }, { profileDir });

    const store = createStore({ dbPath: path.join(profileDir, "os.db") });
    const calls = [];
    const preflights = [];
    let buildAttempt = 0;
    let auditAttempt = 0;
    const planners = [];

    const fakeRunner = async ({ provider, prompt, cwd, resultFile, mode, model, effort, workerPath, timeoutMs, maxTimeoutMs }) => {
      assert.equal(preflights.length, calls.length + 1);
      assert.deepEqual(preflights.at(-1), { provider, modelId: model, effort, cwd });
      assert.equal(workerPath, `${provider}-fixture`);
      calls.push({ provider, mode, model, effort });
      let payload;

      if (prompt.includes("AI-first OS Intake")) {
        assert.equal(mode, "read");
        assert.match(prompt, /what did we change\?/i);
        assert.match(prompt, /Update index\.js to return 42/);
        payload = { status: "answer", answer: "The build changes index.js to return 42." };
      } else if (prompt.includes("Builder Clarification Request")) {
        payload = { status: "plan_answer", answer: "Return 42 for valid input.", planAddendum: "Export value 42." };
      } else if (prompt.includes("AI-first OS Architect / Planner")) {
        planners.push(provider);
        assert.equal(timeoutMs, effort === "xhigh" ? 600000 : 180000);
        assert.equal(maxTimeoutMs, effort === "xhigh" ? 1200000 : undefined);
        if (planners.length === 1) return { ok: true, provider, structured: { status: "plan_ready" } };
        payload = { status: "plan_ready", planMarkdown: "# Plan\nUpdate index.js to export 42.\n", verificationCommands: ["node -e 'process.exit(0)'"] };
      } else if (prompt.includes("AI-first OS Builder")) {
        buildAttempt++;
        if (buildAttempt === 1) {
          // Builder asks Planner a technical question on the terminal bus!
          payload = { status: "clarify_plan", question: "Should index.js return 42 or 41?" };
        } else if (buildAttempt === 2) {
          fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = () => 41;\n", "utf8");
          payload = { status: "completed", summary: "Updated index.js." };
        } else {
          // Fix round addresses audit finding!
          fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = () => 42;\n", "utf8");
          payload = { status: "completed", summary: "Fixed index.js to return 42." };
        }
      } else if (prompt.includes("AI-first OS Independent Auditor")) {
        auditAttempt++;
        // Verify auditor receives real ground-truth diff!
        assert.match(prompt, /Ground-Truth Git Diff/);
        if (auditAttempt === 1) {
          assert.match(prompt, /\+module\.exports = \(\) => 41;/);
          payload = {
            status: "findings",
            summary: "Wrong return value",
            findings: [{ file: "index.js", line: 1, severity: "high", detail: "Returns 41 instead of 42", suggestedFix: "Change 41 to 42" }],
          };
        } else {
          assert.match(prompt, /\+module\.exports = \(\) => 42;/);
          payload = { status: "clean", summary: "Diff returns 42 and matches plan." };
        }
      }

      fs.writeFileSync(resultFile, JSON.stringify(payload), "utf8");
      return { ok: true, provider, exitCode: 0, stdout: "", stderr: "", structured: payload };
    };

    const pipeline = createPipeline({
      store,
      getProfile: () => loadProfile({ profileDir }),
      profileDir,
      runsDir: path.join(profileDir, "runs"),
      worktreesDir: path.join(profileDir, "worktrees"),
      detect: allSignedIn,
      preflight: { async check({ provider, modelId, effort, cwd }) {
        preflights.push({ provider, modelId, effort, cwd });
        return { ok: true, workerPath: `${provider}-fixture` };
      } },
      runner: fakeRunner,
      runVerification: async () => ({ ok: true, output: "All checks passed." }),
    });

    // Simulate locked brief coming in from Muse/GrokBot!
    const task = store.createTask({
      title: "Return 42 from business-app",
      text: "Update index.js to return 42",
      source: "muse",
      projectName: "business-app",
      projectPath: repo,
      stakes: "critical",
      brief: { title: "Return 42 from business-app", project: "business-app", complexity: "normal", summary: "Update index.js to return 42" },
    });

    const res = await pipeline.processTask(task.id);
    assert.equal(res.status, "ready_to_ship");
    assert.equal(res.delivery.awaitingShip, true);
    assert.equal(res.delivery.merged, false);
    assert.equal(res.delivery.auditRounds, 2);
    // Distinct auditor invariant verified!
    assert.notEqual(res.delivery.builder, res.delivery.auditor);
    assert.deepEqual(planners, ["claude", "codex"]);
    assert.equal(preflights.length, calls.length);

    // Terminal bus recorded the full agent-to-agent conversation!
    const bus = store.getBusMessages(task.id).map(m => m.msgType);
    assert.deepEqual(bus, ["worker_handoff", "plan_ready", "clarify_plan", "plan_answer", "build_complete", "audit_findings", "fix_applied", "audit_clean"]);

    // Main repo is still untouched until owner taps Merge!
    assert.equal(fs.readFileSync(path.join(repo, "index.js"), "utf8").replace(/\r\n/g, "\n"), "module.exports = () => 1;\n");

    // Obsidian vault received the delivery note!
    assert.ok(fs.existsSync(path.join(vault, "AI-first OS", "Projects", "business-app.md")));

    // 1-tap Ship approval merges cleanly into main!
    const shipApproval = store.listOpenApprovals({ taskId: task.id, kind: "ship" })[0];
    assert.ok(shipApproval);
    const pendingBuild = store.getTask(task.id);
    const discussion = pipeline.replyToTask(task.id, { reply: "What did we change?", source: "phone" });
    assert.notEqual(discussion.id, task.id);
    assert.equal(discussion.stage, "intake");
    assert.equal((await pipeline.processTask(discussion.id)).status, "done");
    assert.equal(store.getThread(discussion.id).at(-1).content, "The build changes index.js to return 42.");
    assert.deepEqual(store.getTask(task.id), pendingBuild);
    assert.deepEqual(store.listOpenApprovals({ taskId: task.id, kind: "ship" }), [shipApproval]);
    assert.equal(fs.readFileSync(path.join(repo, "index.js"), "utf8").replace(/\r\n/g, "\n"), "module.exports = () => 1;\n");

    store.answerApproval({ id: shipApproval.id, value: "merge", digest: shipApproval.digest, source: "phone" });
    const shipped = await pipeline.executeShipApproval(shipApproval, "merge");
    assert.equal(shipped.ok, true);
    assert.equal(shipped.merged, true);
    assert.equal(fs.readFileSync(path.join(repo, "index.js"), "utf8").replace(/\r\n/g, "\n"), "module.exports = () => 42;\n");

    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("conversational intake answers casual follow-ups in context and clarifies ambiguous work", async () => {
  const tmp = mkTmp("aios-v2-conversation-");
  const store = createStore({ dbPath: ":memory:" });
  try {
    const prompts = [];
    const workers = [];
    const pipeline = createPipeline({
      store, profileDir: tmp, runsDir: path.join(tmp, "runs"), worktreesDir: path.join(tmp, "worktrees"),
      getProfile: () => ({
        models: { disabledProviders: ["opencode", "antigravity", prompts.length ? "claude" : "codex"] },
      }),
      detect: allSignedIn,
      runner: async ({ provider, model, effort, mode, prompt }) => {
        assert.equal(mode, "read");
        workers.push({ provider, model, effort });
        prompts.push(prompt);
        if (prompts.length === 1) {
          assert.match(prompt, /thinking about a neighborhood book club/i);
          return { ok: true, structured: { status: "answer", answer: "Start with a short story and a few neighbors." } };
        }
        if (prompts.length === 2) {
          assert.match(prompt, /what would make that less intimidating\?/i);
          assert.match(prompt, /Start with a short story and a few neighbors/);
          return { ok: true, structured: { status: "answer", answer: "Make the first meeting optional and low pressure." } };
        }
        assert.match(prompt, /could you build it\?/i);
        return {
          ok: true,
          structured: { status: "clarify", questions: ["What would you like built for the book club?"] },
        };
      },
    });
    const task = store.createTask({ text: "Hey, I’m thinking about a neighborhood book club.", source: "phone" });
    assert.equal((await pipeline.processTask(task.id)).status, "done");
    const firstAnswer = store.getThread(task.id).at(-1);
    assert.equal(firstAnswer.role, "assistant");
    assert.equal(firstAnswer.kind, "message");
    assert.equal(firstAnswer.agent, workers[0].provider);
    assert.deepEqual(firstAnswer.meta, { modelId: workers[0].model, effort: workers[0].effort });
    assert.equal(store.getTask(task.id).delivery, null);

    const reopened = pipeline.replyToTask(task.id, { reply: "What would make that less intimidating?", source: "phone" });
    assert.equal(reopened.id, task.id, "casual follow-ups should remain in the same thread");
    assert.equal(reopened.stage, "intake");
    assert.equal((await pipeline.processTask(task.id)).status, "done");
    const secondAnswer = store.getThread(task.id).at(-1);
    assert.equal(secondAnswer.content, "Make the first meeting optional and low pressure.");
    assert.notEqual(firstAnswer.agent, secondAnswer.agent);
    assert.deepEqual(secondAnswer.meta, { modelId: workers[1].model, effort: workers[1].effort });
    assert.deepEqual(store.getThread(task.id)[1], firstAnswer, "the original reply retains its own worker metadata");

    pipeline.replyToTask(task.id, { reply: "Could you build it?", source: "phone" });
    assert.equal((await pipeline.processTask(task.id)).status, "waiting_user");
    const thread = store.getThread(task.id);
    assert.equal(thread.at(-1).content, "What would you like built for the book club?");
    assert.equal(thread.at(-1).agent, workers[2].provider);
    assert.deepEqual(thread.at(-1).meta, { modelId: workers[2].model, effort: workers[2].effort });
    assert.ok(thread.filter(message => message.role === "owner").every(message => message.agent === null && !message.meta.modelId));
    assert.equal(store.getTask(task.id).brief, null);
    assert.equal(prompts.length, 3);
    assert.equal(fs.existsSync(path.join(tmp, "worktrees")), false);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("headless permission failures retry intake without reusing a stale timer", async () => {
  const tmp = mkTmp("aios-v2-intake-retry-");
  const store = createStore({ dbPath: ":memory:", now: () => 100000 });
  try {
    store.upsertModel({
      provider: "antigravity", modelId: "gemini-4-neon-low", tier: "workhorse",
      effortLevels: ["low"], status: "listed", isDefault: true,
    });
    const task = store.createTask({ text: "Explain the worker settings." });
    const runsDir = path.join(tmp, "runs");
    const runSpace = createRunSpace({ runsDir, taskId: task.id });
    runSpace.upsertStep({
      id: "intake", status: "in_progress", at: 1, activity: "An earlier attempt",
    });
    const tried = [];
    const pipeline = createPipeline({
      store, profileDir: tmp, runsDir, worktreesDir: path.join(tmp, "worktrees"),
      getProfile: () => ({ models: { disabledProviders: ["opencode"] } }),
      detect: allSignedIn, now: () => 100000,
      runner: async ({ provider, timeoutMs }) => {
        assert.equal(timeoutMs, 90000);
        tried.push(provider);
        if (provider === "antigravity") {
          return { ok: false, failure: { kind: "permission_blocked", reason: "Antigravity needed command permission in headless mode." } };
        }
        return { ok: true, structured: { status: "answer", answer: "Worker settings explained." } };
      },
    });
    assert.equal((await pipeline.processTask(task.id)).status, "done");
    assert.deepEqual(tried, ["antigravity", "claude"]);
    const [step] = runSpace.readSteps();
    assert.equal(step.startedAt, 100000);
    assert.equal(step.endedAt, 100000);
    assert.ok(!step.activities.includes("An earlier attempt"));
    assert.equal(store.getBusMessages(task.id)[0].payload.reason, "permission_blocked");
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a Codex limit hands the same worktree to Claude and then Antigravity", async () => {
  const tmp = mkTmp("aios-v2-failover-");
  try {
    const profileDir = path.join(tmp, ".aios");
    const repo = path.join(tmp, "side-toy");
    await initRepo(repo);

    saveProfile({
      owner: "Tester",
      projectRoots: [tmp],
      projects: [{ name: "side-toy", path: repo, stakes: "sandbox", mergePolicy: "auto" }],
    }, { profileDir });

    const store = createStore({ dbPath: path.join(profileDir, "os.db") });
    const triedBuilders = [];
    store.upsertModel({
      provider: "antigravity", modelId: "gemini-4-neon-high", tier: "workhorse",
      effortLevels: ["high"], status: "listed", isDefault: true,
    });

    const fakeRunner = async ({ provider, prompt, cwd, resultFile }) => {
      if (prompt.includes("AI-first OS Builder")) {
        triedBuilders.push(provider);
        if (provider === "codex") {
          fs.writeFileSync(path.join(cwd, "checkpoint.txt"), "Partial work from Codex.\n");
        } else {
          assert.equal(fs.readFileSync(path.join(cwd, "checkpoint.txt"), "utf8"), "Partial work from Codex.\n");
          assert.match(prompt, /## Worker handoff/);
          assert.match(prompt, /Continue in this same worktree/);
          assert.match(prompt, /Keep the public interface unchanged\./);
        }
        if (provider === "codex" || provider === "claude") {
          return {
            ok: false,
            provider,
            exitCode: 1,
            failure: { kind: "exhausted", provider, resetAt: Date.now() + 3600_000, reason: "Usage limit reached" },
          };
        }
        fs.writeFileSync(path.join(cwd, "index.js"), "module.exports = () => 99;\n", "utf8");
        const payload = { status: "completed", summary: "Updated sandbox to 99." };
        fs.writeFileSync(resultFile, JSON.stringify(payload), "utf8");
        return { ok: true, provider, exitCode: 0, structured: payload };
      }
      if (prompt.includes("AI-first OS Independent Auditor")) {
        const payload = { status: "clean", summary: "Looks good." };
        fs.writeFileSync(resultFile, JSON.stringify(payload), "utf8");
        return { ok: true, provider, exitCode: 0, structured: payload };
      }
      return { ok: false, provider, exitCode: 1, failure: { kind: "error", provider, reason: "unexpected" } };
    };

    const pipeline = createPipeline({
      store,
      getProfile: () => loadProfile({ profileDir }),
      profileDir,
      runsDir: path.join(profileDir, "runs"),
      worktreesDir: path.join(profileDir, "worktrees"),
      detect: allSignedIn,
      runner: fakeRunner,
    });

    const task = store.createTask({
      title: "Quick tweak on side-toy",
      text: "Update index.js to 99",
      projectName: "side-toy",
      projectPath: repo,
      stakes: "sandbox",
      brief: { title: "Quick tweak on side-toy", project: "side-toy", complexity: "trivial", summary: "Update index.js to 99" },
    });
    store.updateTask(task.id, { assignedAgent: "codex" });
    store.addThreadMessage({ taskId: task.id, role: "owner", content: "Keep the public interface unchanged." });

    const res = await pipeline.processTask(task.id);
    assert.equal(res.status, "done");
    assert.equal(res.delivery.merged, true);
    assert.deepEqual(triedBuilders, ["codex", "claude", "antigravity"]);
    assert.equal(store.getQuota(triedBuilders[0]).status, "exhausted");
    assert.equal(store.getBusMessages(task.id).filter(message => message.msgType === "worker_handoff").length, 2);
    assert.equal(fs.readFileSync(path.join(repo, "index.js"), "utf8").replace(/\r\n/g, "\n"), "module.exports = () => 99;\n");

    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
