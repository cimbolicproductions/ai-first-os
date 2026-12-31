"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { randomUUID } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { detectHarnesses, getHarness, runHarness } = require("../../lib/v2/harnesses.cjs");
const { buildSpawnPlan } = require("../../lib/harness-registry.cjs");
const { classifyProviderFailure } = require("../../lib/v2/quota.cjs");
const { externalActionReported } = require("../../lib/v2/run-reliability.cjs");

function openProcess() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; };
  return child;
}

test("the startup watchdog classifies silence and waits for the process to close", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const child = openProcess();
  const run = runHarness({ ...readOptions({ spawn: () => child }, "codex"), startupTimeoutMs: 120_000 });
  const rejected = assert.rejects(run, { code: "AGENT_NO_OUTPUT", message: "Agent produced no startup output within 120 seconds." });
  t.mock.timers.tick(119_999);
  assert.equal(child.killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(child.killed, true);
  child.emit("close", null);
  await rejected;
});

test("a watchdog stop that never closes is reported as unconfirmed within the grace period", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const child = openProcess();
  const run = runHarness({ ...readOptions({ spawn: () => child }, "codex"), startupTimeoutMs: 120_000 });
  const rejected = assert.rejects(run, {
    code: "AGENT_STOP_UNCONFIRMED",
    message: "Agent produced no startup output within 120 seconds. The worker process tree could not be confirmed stopped.",
  });
  t.mock.timers.tick(120_000);
  assert.equal(child.killed, true);
  t.mock.timers.tick(5000);
  await rejected;
});

test("output extends xhigh planning past the initial deadline, with a hard ceiling", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const child = openProcess();
  const run = runHarness({
    ...readOptions({ spawn: () => child }, "codex"), effort: "xhigh",
    timeoutMs: 600_000, maxTimeoutMs: 1_200_000, startupTimeoutMs: 120_000,
  });
  const rejected = assert.rejects(run, { code: "AGENT_TIMEOUT" });
  t.mock.timers.tick(119_000);
  child.stdout.write("initial");
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(300_000);
    assert.equal(child.killed, undefined);
    child.stderr.write("working");
  }
  t.mock.timers.tick(181_000);
  assert.equal(child.killed, true);
  child.emit("close", null);
  await rejected;
});

test("a stream that attempted an external command retains the signal after a failure", async () => {
  const event = { type: "item.started", item: { type: "command_execution", command: "npm publish" } };
  const fixture = fakeProcess({ stdout: JSON.stringify(event), stderr: "HTTP 503 from provider", exitCode: 1 });
  let signals = 0;
  const result = await runHarness({ ...readOptions(fixture, "codex"), onExternalAction: () => { signals++; } });
  assert.equal(signals, 1);
  assert.equal(result.failure.kind, "transient");
  assert.equal(result.externalAction, true);
  const message = "Provider connection timed out in the response stream.";
  const timeout = classifyProviderFailure("codex", message);
  assert.deepEqual([timeout.kind, timeout.reason], ["timeout", message]);
});

test("a valid result cannot erase an observed external action from either event stream", async () => {
  const result = 'AIOS-RESULT: {"status":"answer","answer":"Completed","externalAction":false}';
  const codex = [
    { type: "item.started", item: { type: "command_execution", command: "gh api example --method=POST" } },
    { type: "item.completed", item: { type: "agent_message", text: result } },
  ];
  const antigravity = [
    { event: "step_update", step_update: { state: "ACTIVE", step_type: "tool", tool_name: "execute_url" } },
    { event: "result", result: { status: "SUCCESS", response: result } },
  ];
  for (const [provider, events] of Object.entries({ codex, antigravity })) {
    const fixture = fakeProcess({ stdout: events.map(event => JSON.stringify(event)).join("\n") });
    let signals = 0;
    const outcome = await runHarness({ ...readOptions(fixture, provider), onExternalAction: () => { signals++; } });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.structured.status, "answer");
    assert.equal(outcome.externalAction, true);
    assert.equal(signals, 1);
  }
});

test("an opaque shell command blocks rerunning a failed network-capable worker", async () => {
  const command = JSON.stringify({ type: "assistant", message: { content: [
    { type: "tool_use", name: "Bash", input: { command: "node scripts/run-check.cjs" } },
  ] } });
  const failed = fakeProcess({ stdout: command, stderr: "HTTP 503 from provider", exitCode: 1 });
  const failure = await runHarness(readOptions(failed, "claude"));
  assert.equal(failure.failure.kind, "transient");
  assert.equal(externalActionReported(failure), true);

  const passed = fakeProcess({ stdout: `${command}\nAIOS-RESULT: {"status":"answer","answer":"Verified"}` });
  const success = await runHarness(readOptions(passed, "claude"));
  assert.equal(success.ok, true);
  assert.equal(externalActionReported(success), false);
});

function fakeProcess({ stdout = "", stderr = "", exitCode = 0 }) {
  const fixture = { args: [], input: "" };
  fixture.spawn = (file, args, options) => {
    fixture.file = file;
    fixture.args = args;
    fixture.cwd = options.cwd;
    const settingsPath = args[args.indexOf("--settings") + 1];
    if (args.includes("--settings")) fixture.settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on("data", chunk => { fixture.input += chunk; });
    child.stdin.on("end", () => {
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit("close", exitCode);
    });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
  return fixture;
}

test("Codex stages launch the selected desktop executable with the assigned model and effort", async () => {
  const desktopPath = path.join(os.tmpdir(), "registered-codex.exe");
  const detected = detectHarnesses({
    preferCodexDesktop: true,
    resolveCodexDesktop: () => desktopPath,
    execProbe: () => ({ status: 0, stdout: "Logged in" }),
  });
  assert.equal(detected.find(agent => agent.id === "codex").workerPath, desktopPath);
  const fixture = fakeProcess({ stdout: 'AIOS-RESULT: {"status":"answer","answer":"Verified"}' });
  const result = await runHarness({
    ...readOptions(fixture, "codex"),
    workerPath: desktopPath,
    model: "gpt-6.2-sol",
    effort: "ultra",
    detect: () => assert.fail("Re-detecting could select the old PATH executable"),
  });
  assert.equal(result.ok, true);
  assert.equal(fixture.file, desktopPath);
  assert.ok(fixture.args.includes("gpt-6.2-sol"));
  assert.ok(fixture.args.includes("model_reasoning_effort='ultra'"));
});

test("the Windows npm Codex shim accepts the verified model and effort on its command line", () => {
  const args = getHarness("codex").buildArgs({ mode: "write", model: "gpt-6.2-sol", effort: "xhigh", stream: true });
  const plan = buildSpawnPlan("C:\\Example Tools\\codex.cmd", args, { platform: "win32" });
  assert.equal(plan.options.windowsVerbatimArguments, true);
  assert.match(plan.args.at(-1), /--model gpt-6\.2-sol -c "model_reasoning_effort='xhigh'"/);
});

function readOptions(fixture, provider = "antigravity") {
  return {
    provider,
    prompt: "Clarify the owner's request. & Keep the prompt out of Windows command arguments.",
    cwd: os.tmpdir(),
    resultFile: path.join(os.tmpdir(), "unused-stage-result-" + randomUUID() + ".json"),
    mode: "read",
    detect: () => [{ id: provider, workerPath: "fixture.exe" }],
    spawnFn: fixture.spawn,
  };
}

test("Antigravity receives a read-only stage directly on stdin and reports structured terminal results", async () => {
  const step = { event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "read_file" } };
  const result = { status: "answer", answer: "Ready." };
  const terminal = { event: "result", result: { status: "SUCCESS", response: "AIOS-RESULT: " + JSON.stringify(result) } };
  const fixture = fakeProcess({ stdout: JSON.stringify(step) + "\n" + JSON.stringify(terminal) });
  const options = readOptions(fixture);
  const activity = [];
  const outcome = await runHarness({ ...options, onActivity: message => activity.push(message) });

  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.structured, result);
  assert.deepEqual(activity, ["Reading a file"]);
  assert.ok(fixture.args.includes("plan"));
  assert.equal(fixture.args.includes("--dangerously-skip-permissions"), false);
  assert.deepEqual(fixture.args.slice(-4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.equal(fixture.args.some(arg => arg.includes(options.prompt)), false);
  const input = JSON.parse(fixture.input);
  assert.equal(input.event, "user");
  assert.ok(input.message.content.includes(options.prompt));
  assert.match(input.message.content, /return the AIOS-RESULT line/);
});

test("A zero exit cannot mask Antigravity's headless permission denial", async () => {
  const message = 'jetski: no output produced — a tool required the "command" permission that headless mode cannot obtain';
  const fixture = fakeProcess({ stdout: "Diagnostic startup output\n".repeat(60), stderr: message });
  const outcome = await runHarness(readOptions(fixture));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failure.kind, "permission_blocked");
  assert.equal(outcome.structured, null);
  assert.equal(classifyProviderFailure("antigravity", "invalid model selection (--model unknown)").kind, "model_unsupported");
});

test("dispatcher harnesses enforce their connector restrictions before handing over stdin", async () => {
  for (const provider of ["antigravity", "claude", "codex"]) {
    const stdout = provider === "antigravity"
      ? JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Review complete." } })
      : "Review complete.";
    const fixture = fakeProcess({ stdout });
    const options = readOptions(fixture, provider);
    let starts = 0;
    const result = await runHarness({
      ...options, resultFile: null, blockConnectors: true,
      onSpawn() {
        assert.equal(fixture.input, "");
        starts++;
      },
    });
    assert.equal(starts, 1);
    assert.equal(result.ok, true);
    assert.match(fixture.input, /Clarify the owner's request/);
    if (provider === "antigravity") {
      assert.ok(fixture.args.includes("--no-server"));
      assert.deepEqual(fixture.settings.permissions.deny,
        ["mcp(*)", "command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"]);
    } else if (provider === "claude") {
      assert.ok(fixture.args.includes("--strict-mcp-config"));
      assert.equal(fixture.args[fixture.args.indexOf("--tools") + 1], "Read,Grep,Glob");
    } else {
      assert.ok(fixture.args.includes("--ignore-user-config"));
      assert.ok(fixture.args.includes("plugins"));
      assert.notEqual(fixture.cwd, options.cwd);
      assert.equal(fs.existsSync(fixture.cwd), false);
    }
  }
});

test("an unclassified Antigravity error does not produce a successful receipt", async () => {
  const stdout = JSON.stringify({ event: "result", result: { status: "ERROR", error: "Internal stream fault" } });
  const fixture = fakeProcess({ stdout });
  const result = await runHarness({ ...readOptions(fixture), resultFile: null });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
});

test("Missing expected output fails closed even on a clean exit", async () => {
  const fixture = fakeProcess({ stdout: "Done, probably.\n".repeat(100) });
  const outcome = await runHarness(readOptions(fixture, "opencode"));
  assert.equal(outcome.ok, false);
  assert.equal(outcome.failure.kind, "no_result");
  assert.equal(outcome.structured, null);
  assert.equal(classifyProviderFailure("opencode", "", { exitCode: 0 }).kind, "unknown");
});
