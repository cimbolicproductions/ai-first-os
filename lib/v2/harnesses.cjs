"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { claudeSettings, openCodeConfig, ensureAntigravityGuard, isPurchaseCommand } = require("../no-purchase.cjs");
const { buildSpawnPlan, stopProcessTree, ownGroup, olderThan, underTest, getAntigravityFallbackPaths } = require("../harness-registry.cjs");
const { locateBinary } = require("../agent-auth.cjs");
const { readClaudeEvent, readCodexEvent, plainLine } = require("../activity.cjs");
const { classifyProviderFailure } = require("./quota.cjs");
const { parseModelListing } = require("./model-catalog.cjs");
const { actionInEvent } = require("./run-reliability.cjs");

/**
 * Unified 4-CLI Terminal Harness Adapter Layer (Claude Code, Codex, Antigravity/Gemini, OpenCode).
 *
 * Key upgrades over v1:
 * - Passes model + reasoning effort flags uniformly (Claude --effort, Codex model_reasoning_effort, etc.)
 * - Antigravity covers Gemini models cleanly alongside Claude Code, Codex, and free OpenCode
 * - Uses structured file-first output contracts (<runDir>/stage-result.json) so trailing
 *   chatter never causes false failures and blocked runs are never marked Done
 * - Combines stdout streaming with worktree mtime liveness checks
 */

const isWin = process.platform === "win32";
const win = (...names) => names;
const STOP_GRACE_MS = 5000;

const METERED_CREDENTIALS = Object.freeze([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY",
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "CURSOR_API_KEY",
  "OPENCODE_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "PERPLEXITY_API_KEY", "XAI_API_KEY", "GROQ_API_KEY",
]);
const GOOGLE_ALTERNATE_AUTH = new Set(["AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS"]);
let codexDesktopCache;

function subscriptionEnvironment(provider) {
  return Object.fromEntries(Object.keys(process.env)
    .filter(name => METERED_CREDENTIALS.includes(name.toUpperCase())
      || (provider === "antigravity" && GOOGLE_ALTERNATE_AUTH.has(name.toUpperCase())))
    .map(name => [name, undefined]));
}

const HARNESS_SPECS = Object.freeze([
  {
    id: "claude",
    label: "Claude Code",
    workerBinaries: isWin ? win("claude.exe", "claude.cmd") : ["claude"],
    install: { npm: "@anthropic-ai/claude-code" },
    signIn: { args: ["auth", "login"], mode: "oauth-cli" },
    status: {
      args: ["auth", "status"],
      parse(out) {
        try { return JSON.parse(out).loggedIn === true; } catch { return null; }
      },
    },
    authFiles: home => [path.join(home, ".claude", ".credentials.json"), path.join(home, ".claude.json")],
    stream: "claude",
    settings: ({ mode, allowConnectors = false, blockConnectors = false }) =>
      claudeSettings({ blockConnectors: blockConnectors || (mode === "write" && !allowConnectors) }),
    buildArgs({ mode, model, effort, stream, settingsFile, blockConnectors }) {
      return [
        "-p",
        ...(stream ? ["--output-format", "stream-json", "--verbose"] : ["--output-format", "text"]),
        "--permission-mode", mode === "write" ? "bypassPermissions" : "plan",
        ...(blockConnectors ? ["--strict-mcp-config", "--tools", "Read,Grep,Glob"] : []),
        ...(settingsFile ? ["--settings", settingsFile] : []),
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : []),
      ];
    },
  },
  {
    id: "codex",
    label: "Codex",
    dispatchHelp: { args: ["exec", "--help"], flags: ["--ignore-user-config"] },
    workerBinaries: isWin ? win("codex.exe", "codex.cmd") : ["codex"],
    install: { npm: "@openai/codex" },
    signIn: { args: ["login"], mode: "oauth-cli" },
    status: {
      args: ["login", "status"],
      parse(out, code) {
        if (code !== 0) return false;
        return /logged in/i.test(out) && !/not logged in/i.test(out);
      },
    },
    authFiles: home => [path.join(home, ".codex", "auth.json")],
    stream: "codex",
    buildArgs({ mode, model, effort, stream, allowNetwork = false, outputSchemaFile = null, blockConnectors }) {
      return [
        "exec",
        ...(stream ? ["--json"] : []),
        "--skip-git-repo-check",
        "--sandbox", mode === "write" ? "workspace-write" : "read-only",
        ...(mode === "write" ? ["-c", `sandbox_workspace_write.network_access=${allowNetwork ? "true" : "false"}`] : []),
        "--disable", "apps",
        ...(blockConnectors ? ["--ignore-user-config", "--disable", "plugins"] : []),
        ...(model ? ["--model", model] : []),
        // A TOML literal string also survives the Windows npm command shim.
        ...(effort ? ["-c", `model_reasoning_effort='${effort}'`] : []),
        ...(outputSchemaFile ? ["--output-schema", outputSchemaFile] : []),
        "-",
      ];
    },
  },
  {
    id: "antigravity",
    label: "Antigravity",
    dispatchHelp: { args: ["--help"], flags: ["--settings", "--no-server"] },
    workerBinaries: isWin ? win("agy.exe", "agy.cmd") : ["agy"],
    ideBinaries: isWin ? win("antigravity.cmd", "antigravity.exe") : ["antigravity"],
    ideFallbacks: getAntigravityFallbackPaths,
    signIn: { args: [], mode: "desktop-app" },
    listModelsArgs: ["models"],
    status: {
      args: ["models"],
      parse(out, code) {
        if (code === 0 && /^\S+\t\S/m.test(out)) return true;
        if (/sign ?in|log ?in|logged out|unauthenticated/i.test(out)) return false;
        return null;
      },
    },
    authFiles: home => [path.join(home, ".gemini", "antigravity")],
    stream: "antigravity",
    guard() {
      const home = process.env.AIOS_AGY_HOOK_HOME;
      if (process.env.NODE_TEST_CONTEXT && !home) return false;
      return ensureAntigravityGuard(home ? { home } : {});
    },
    guardedEnv: { AIOS_AGY_WORKER: "1" },
    settings: ({ blockConnectors }) => blockConnectors ? {
      permissions: {
        deny: ["mcp(*)", "command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"],
      },
    } : null,
    buildArgs({ mode, model, cwd, guarded, settingsFile }) {
      return [
        "--print-timeout", "30m",
        ...(mode === "write" ? (guarded ? [] : ["--mode", "accept-edits"]) : ["--mode", "plan"]),
        ...(settingsFile ? ["--no-server", "--settings", settingsFile] : []),
        "--add-dir", cwd,
        ...(model ? ["--model", model] : []),
        "--input-format", "stream-json",
        "--output-format", "stream-json",
      ];
    },
  },
  {
    id: "opencode",
    label: "OpenCode (free)",
    free: true,
    workerBinaries: isWin ? win("opencode.exe", "opencode.cmd") : ["opencode"],
    version: { args: ["--version"], min: "1.19.0" },
    install: { npm: "opencode-ai" },
    signIn: { args: [], mode: "none" },
    listModelsArgs: ["models"],
    authFiles: () => [],
    env: { OPENCODE_CONFIG_CONTENT: openCodeConfig() },
    buildArgs({ mode, model, cwd }) {
      return [
        "run",
        ...(cwd ? ["--dir", cwd] : []),
        "--agent", mode === "write" ? "build" : "plan",
        "--auto",
        ...(model ? ["-m", model] : []),
      ];
    },
  },
]);

function getHarness(id) {
  return HARNESS_SPECS.find(h => h.id === String(id || "").toLowerCase()) || null;
}

function workerFallbackPaths(spec, homeDir = os.homedir(), env = process.env, platform = process.platform) {
  const fallbacks = [];
  if (spec.id === "claude") {
    fallbacks.push(path.join(homeDir, ".local", "bin", platform === "win32" ? "claude.exe" : "claude"));
  }
  if (platform === "win32" && env.APPDATA) {
    fallbacks.push(...spec.workerBinaries.map(binary => path.join(env.APPDATA, "npm", binary)));
  }
  return fallbacks;
}

function probeBinary(spec, binaryPath, args, execProbe, env) {
  try {
    const plan = buildSpawnPlan(binaryPath, args, { env });
    const res = execProbe(plan.file, plan.args, {
      cwd: path.dirname(binaryPath),
      encoding: "utf8",
      windowsHide: true,
      timeout: 8000,
      ...plan.options,
    });
    return res;
  } catch {
    return { error: true, status: null, stdout: "", stderr: "" };
  }
}

function locateCodexDesktopCandidates({ env = process.env, execProbe = spawnSync } = {}) {
  if (!isWin || (execProbe === spawnSync && underTest())) return [];
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
  if (execProbe === spawnSync && codexDesktopCache?.systemRoot === systemRoot && codexDesktopCache.until > Date.now()
      && codexDesktopCache.binaries.every(binary => fs.existsSync(binary))) {
    return codexDesktopCache.binaries;
  }
  const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.SignatureKind -eq 'Store' } | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation";
  const result = execProbe(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", env, windowsHide: true, timeout: 8000,
  });
  const directories = result?.status === 0 ? String(result.stdout || "").trim().split(/\r?\n/) : [];
  const binaries = directories.map(directory => directory.trim()).filter(directory => path.isAbsolute(directory))
    .map(directory => path.join(directory, "app", "resources", "codex.exe"))
    .filter(candidate => fs.existsSync(candidate));
  if (execProbe === spawnSync) codexDesktopCache = { systemRoot, binaries, until: Date.now() + (binaries.length ? 120000 : 10000) };
  return binaries;
}

function locateCodexDesktop(options) {
  return locateCodexDesktopCandidates(options)[0] || null;
}

function detectHarnesses({
  execProbe = spawnSync, homeDir = os.homedir(), env = process.env, workspaceRoot = null,
  preferCodexDesktop = false, resolveCodexDesktop = locateCodexDesktop, probeStatus = true,
} = {}) {
  return HARNESS_SPECS.map(spec => {
    const workerFallbacks = workerFallbackPaths(spec, homeDir, env);
    const desktopPath = spec.id === "codex" && preferCodexDesktop ? resolveCodexDesktop({ env, execProbe }) : null;
    const workerPath = desktopPath || locateBinary(spec.workerBinaries, { env, workspaceRoot, fallbackPaths: workerFallbacks });
    const idePath = spec.ideBinaries
      ? locateBinary(spec.ideBinaries, { env, workspaceRoot, fallbackPaths: spec.ideFallbacks?.(homeDir, env) || [] })
      : null;
    const binaryPath = workerPath || idePath;

    let outdated = false;
    if (probeStatus && workerPath && spec.version) {
      const vRes = probeBinary(spec, workerPath, spec.version.args, execProbe, env);
      if (!vRes.error && vRes.status === 0) {
        outdated = olderThan(String(vRes.stdout || "").trim(), spec.version.min);
      }
    }

    let probed = null;
    if (probeStatus && workerPath && !spec.free && spec.status) {
      const sRes = probeBinary(spec, workerPath, spec.status.args, execProbe, env);
      if (!sRes.error && sRes.status !== null && sRes.status !== undefined) {
        probed = spec.status.parse(`${sRes.stdout || ""}\n${sRes.stderr || ""}`.trim(), sRes.status);
      }
    }

    const hasAuthFile = spec.authFiles(homeDir).some(p => {
      try { return fs.existsSync(p); } catch { return false; }
    });
    const signedIn = !outdated && (spec.free ? Boolean(workerPath) : Boolean(binaryPath) && (probed === null ? hasAuthFile : probed));

    return {
      id: spec.id,
      label: spec.label,
      installed: Boolean(binaryPath),
      workerPath,
      idePath,
      headless: Boolean(workerPath) && !outdated,
      free: spec.free === true,
      outdated,
      signedIn,
      authVerified: spec.free ? signedIn : probed === true,
      canInstall: Boolean(spec.install),
      signInMode: spec.signIn?.mode || "none",
      state: !binaryPath ? "missing" : outdated ? "outdated" : signedIn ? "signed-in" : "installed",
    };
  });
}

async function listLiveModels(providerId, { detect = null, spawnFn = spawn, timeoutMs = 15000 } = {}) {
  const spec = getHarness(providerId);
  if (!spec?.listModelsArgs) return null;
  if (underTest() && spawnFn === spawn) return [];
  const workerPath = detect
    ? (await detect()).find(h => h.id === spec.id)?.workerPath
    : locateBinary(spec.workerBinaries);
  if (!workerPath) return [];
  const plan = buildSpawnPlan(workerPath, spec.listModelsArgs);
  const ran = await runSubprocess(plan, {
    cwd: os.tmpdir(), stdin: "", env: subscriptionEnvironment(spec.id), timeoutMs, spawnFn,
  });
  if (ran.code !== 0) return [];
  return parseModelListing(spec.id, ran.stdout);
}

/**
 * Extracts structured stage output reliably without breaking on trailing prose.
 * Order:
 *   1. Designated JSON file written by the agent (stage-result.json)
 *   2. Native structured response from the CLI
 *   3. Last AIOS-RESULT line, fenced JSON block, or complete JSON response
 */
function extractStructuredOutput({ resultFile = null, stdout = "", structuredOutput = null } = {}) {
  if (resultFile && fs.existsSync(resultFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resultFile, "utf8"));
      if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
        return { source: "file", data: parsed };
      }
    } catch { /* fall through to stdout parsing */ }
  }

  if (structuredOutput && typeof structuredOutput === "object" && typeof structuredOutput.status === "string") {
    return { source: "stream", data: structuredOutput };
  }
  const text = String(stdout || "");
  const aiosLines = [...text.matchAll(/^AIOS-RESULT:\s*(\{[^\r\n]+\})\s*$/gm)];
  for (let i = aiosLines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(aiosLines[i][1]);
      if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
        return { source: "marker", data: parsed };
      }
    } catch { /* try earlier */ }
  }

  const fenced = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(fenced[i][1].trim());
      if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
        return { source: "fence", data: parsed };
      }
    } catch { /* try earlier */ }
  }

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && typeof parsed.status === "string") {
      return { source: "stdout", data: parsed };
    }
  } catch { /* no complete JSON result */ }
  return null;
}

function runSubprocess(plan, {
  cwd, stdin = "", env = {}, timeoutMs = 30 * 60 * 1000, startupTimeoutMs, maxTimeoutMs,
  spawnFn = spawn, signal = null, onLine = null, onSpawn = null,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || Object.assign(new Error("Aborted"), { code: "ABORTED" }));
    const child = spawnFn(plan.file, plan.args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      ...ownGroup(),
      ...plan.options,
    });
    let stdout = "";
    let stderr = "";
    let stopError;
    let stopped = false;
    let treeSignalled = false;
    let stopTimer;
    let settled = false;

    const stop = (force = false) => {
      if (stopped) return;
      stopped = true;
      treeSignalled = stopProcessTree(child, force ? { signal: "SIGKILL" } : undefined);
      stopTimer = setTimeout(() => {
        settled = true;
        cleanup();
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
        reject(stopUnconfirmed(stopError || signal?.reason || new Error("Agent run was aborted.")));
      }, STOP_GRACE_MS);
    };
    function fail(code, message) {
      stopError ||= Object.assign(new Error(message), { code });
      stop(true);
    }
    const timeOut = () => fail("AGENT_TIMEOUT", "Agent run timed out.");
    let timer = setTimeout(timeOut, timeoutMs);
    const hardTimer = maxTimeoutMs && setTimeout(timeOut, maxTimeoutMs);
    let startupTimer = startupTimeoutMs && setTimeout(() => {
      fail("AGENT_NO_OUTPUT", `Agent produced no startup output within ${startupTimeoutMs / 1000} seconds.`);
    }, startupTimeoutMs);
    const onAbort = () => stop(true);
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(hardTimer);
      clearTimeout(startupTimer);
      clearTimeout(stopTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const tails = { out: "", err: "" };
    const emitLines = (key, chunk) => {
      if (!onLine) return;
      const parts = (tails[key] + chunk).split(/\r?\n/);
      tails[key] = parts.pop();
      for (const line of parts) {
        try { onLine(key, line); } catch { /* ignore UI listener errors */ }
      }
    };
    function recordOutput(chunk) {
      if (stopped || !/\S/.test(chunk)) return;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (hardTimer) {
        clearTimeout(timer);
        timer = setTimeout(timeOut, timeoutMs);
      }
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", d => { stdout += d; recordOutput(d); emitLines("out", d); });
    child.stderr?.on("data", d => { stderr += d; recordOutput(d); emitLines("err", d); });
    child.stdin?.on("error", () => {});

    if (onSpawn) child.once("spawn", () => {
      try {
        if (stopped) return;
        onSpawn(child.pid);
        child.stdin?.end(stdin || "");
      } catch (error) {
        stopError ||= error;
        stop();
      }
    });
    else child.stdin?.end(stdin || "");
    child.on("error", err => {
      if (child.pid) {
        stopError ||= err;
        stop(true);
        return;
      }
      cleanup();
      reject(err);
    });
    child.on("close", code => {
      if (settled) return;
      settled = true;
      cleanup();
      if (onLine) {
        for (const [key, tail] of Object.entries(tails)) {
          if (tail) {
            try { onLine(key, tail); } catch { /* ignore UI listener errors */ }
          }
        }
      }
      if (signal?.aborted) reject(signal.reason || Object.assign(new Error("Aborted"), { code: "ABORTED" }));
      else if (stopError) {
        if (child.pid && !processTreeStopped()) {
          stopError = stopUnconfirmed(stopError);
        }
        stopError.partialStdout = stdout.slice(-8000);
        reject(stopError);
      } else resolve({ code, stdout, stderr });
    });

    function stopUnconfirmed(error) {
      return Object.assign(new Error(`${error.message} The worker process tree could not be confirmed stopped.`), {
        code: "AGENT_STOP_UNCONFIRMED", partialStdout: stdout.slice(-8000),
      });
    }

    function processTreeStopped() {
      if (isWin) return treeSignalled;
      try { process.kill(-child.pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
    }
  });
}

function readAntigravityEvent(line) {
  let event;
  try { event = JSON.parse(line); } catch { return null; }
  if (event?.event === "result" && event.result) return { terminalResult: event.result };
  if (event?.event !== "step_update") return null;
  const step = event.step_update;
  if (step?.state !== "ACTIVE" && step?.state !== "DONE") return null;
  if (step.step_type === "agent_response") return { activity: "Thinking it through" };
  if (step.step_type !== "tool") return null;
  const tool = step.tool_name || step.tool_info?.name;
  const actions = {
    run_command: "Running a command",
    read_file: "Reading a file",
    write_file: "Writing a file",
    edit_file: "Editing a file",
    search_web: "Looking something up",
  };
  return { activity: Object.hasOwn(actions, tool) ? actions[tool] : "Using a tool" };
}

const STREAM_READERS = { claude: readClaudeEvent, codex: readCodexEvent, antigravity: readAntigravityEvent };

/**
 * Executes a single harness run with unified safety fences, effort flags,
 * structured output extraction, and multi-provider failure classification.
 */
async function runHarness({
  provider,
  prompt,
  cwd,
  resultFile = null,
  mode = "write",
  model = null,
  effort = null,
  allowNetwork = false,
  allowConnectors = false,
  blockConnectors = false,
  subscriptionOnly = true,
  timeoutMs = 30 * 60 * 1000,
  startupTimeoutMs,
  maxTimeoutMs,
  detect = detectHarnesses,
  workerPath = null,
  spawnFn = spawn,
  onActivity = () => {},
  onExternalAction = () => {},
  onSpawn = null,
  signal = null,
}) {
  const spec = getHarness(provider);
  if (!spec) throw Object.assign(new Error(`Unknown harness "${provider}"`), { code: "UNKNOWN_HARNESS" });
  if (underTest() && spawnFn === spawn) {
    throw Object.assign(new Error("Real harness execution is disabled during tests."), { code: "TEST_GUARD" });
  }

  // Guard against direct purchase prompts leaking into unguarded harnesses like Cursor.
  if (spec.id === "cursor" && isPurchaseCommand(prompt)) {
    throw Object.assign(new Error("Purchase command refused by safety fence."), { code: "SAFETY_REFUSED" });
  }

  const binary = workerPath || detect({ workspaceRoot: cwd }).find(h => h.id === spec.id)?.workerPath;
  if (!binary) {
    throw Object.assign(new Error(`${spec.label} CLI is not installed.`), { code: "HARNESS_MISSING" });
  }

  const guarded = mode === "write" && typeof spec.guard === "function" ? spec.guard() === true : false;
  const readEvent = STREAM_READERS[spec.stream] || null;
  const streaming = Boolean(readEvent);

  let settingsFile = null;
  let isolatedCwd = null;
  const agyStream = spec.id === "antigravity";
  const inputPrompt = agyStream && mode === "read" && resultFile
    ? prompt + "\nFor this read-only stage, return the AIOS-RESULT line in your final response. Do not write a file or run a command to deliver the result."
    : prompt;
  const stdin = agyStream ? JSON.stringify({ event: "user", message: { content: inputPrompt } }) + "\n" : inputPrompt;

  try {
    const settings = spec.settings?.({ mode, allowConnectors, blockConnectors });
    if (settings) {
      settingsFile = path.join(os.tmpdir(), `aios-v2-settings-${crypto.randomUUID()}.json`);
      fs.writeFileSync(settingsFile, JSON.stringify(settings), { encoding: "utf8", flag: "wx" });
    }
    if (spec.id === "codex" && blockConnectors) isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "aios-v2-codex-dispatch-"));
    const args = spec.buildArgs({ mode, model, effort, cwd, stream: streaming, settingsFile, guarded, allowNetwork, blockConnectors });
    const plan = buildSpawnPlan(binary, args);

    const env = {
      ...(spec.env || {}),
      ...(guarded && spec.guardedEnv ? spec.guardedEnv : {}),
      ...(subscriptionOnly ? subscriptionEnvironment(spec.id) : {}),
    };

    let finalAnswer = null;
    let terminalResult = null;
    let observedExternalAction = false;
    // OpenCode's text stream cannot establish which commands ran. Other harnesses
    // report command events, but only Codex can prove its shell is network isolated.
    let retryUnsafe = spec.id === "opencode";
    const streamTexts = [];
    let res;
    try {
      res = await runSubprocess(plan, {
        cwd: isolatedCwd || cwd,
        stdin,
        env,
        timeoutMs,
        startupTimeoutMs,
        maxTimeoutMs,
        spawnFn,
        signal,
        onSpawn,
        onLine(source, line) {
          if (streaming && source === "out") {
            const action = actionInEvent(spec.id, line);
            if (!observedExternalAction && action === "external") {
              observedExternalAction = true;
              onExternalAction();
            }
            if (action === "command" && !retryUnsafe && (spec.id !== "codex" || allowNetwork)) {
              retryUnsafe = true;
              if (!observedExternalAction) onExternalAction();
            }
            const ev = readEvent(line);
            if (ev?.terminalResult) terminalResult = ev.terminalResult;
            if (ev?.result !== undefined) finalAnswer = ev.result;
            if (ev?.text) streamTexts.push(ev.text);
            if (ev?.activity) onActivity(ev.activity);
          } else if (!streaming) {
            const words = plainLine(line);
            if (words) onActivity(words);
          }
        },
      });
    } catch (error) {
      if (observedExternalAction) error.externalAction = true;
      if (retryUnsafe && error.code !== "ENOENT" && error.code !== "HARNESS_MISSING") error.retryUnsafe = true;
      if (streaming && !agyStream && error.partialStdout) error.partialStdout = (finalAnswer || streamTexts.at(-1) || "").slice(-8000);
      if (agyStream && error.partialStdout) error.partialStdout = (terminalResult?.response || "").slice(-8000);
      throw error;
    }

    const effectiveStdout = agyStream ? (terminalResult?.response || "")
      : streaming ? (finalAnswer || streamTexts.at(-1) || res.stdout) : res.stdout;
    const combined = [terminalResult?.error, effectiveStdout, res.stderr].filter(Boolean).join("\n").trim();
    const terminalFailed = Boolean(agyStream && terminalResult && terminalResult.status !== "SUCCESS");
    const expectsResult = Boolean(resultFile) || (agyStream && !terminalResult);
    const parsed = extractStructuredOutput({ resultFile, stdout: effectiveStdout, structuredOutput: terminalResult?.structured_output });
    const structured = res.code === 0 && !terminalFailed && (!agyStream || terminalResult) ? parsed : null;
    const externalAction = parsed?.data?.externalAction || observedExternalAction;

    // Classify quota/auth errors even on clean exit when no valid structured result was emitted.
    if (res.code !== 0 || terminalFailed || (!structured && (expectsResult || combined.length < 1000))) {
      const exitCode = terminalFailed ? (res.code || 1) : (res.code ?? 1);
      const failure = classifyProviderFailure(spec.id, combined, { exitCode, expectsResult });
      if (failure.kind !== "unknown") {
        return {
          ok: false,
          provider: spec.id,
          exitCode,
          failure,
          stdout: effectiveStdout,
          stderr: res.stderr,
          structured: null,
          ...(externalAction ? { externalAction } : {}),
          ...(retryUnsafe ? { retryUnsafe } : {}),
        };
      }
    }

    return {
      ok: res.code === 0 && !terminalFailed,
      provider: spec.id,
      exitCode: terminalFailed ? (res.code || 1) : res.code,
      stdout: effectiveStdout,
      stderr: res.stderr,
      structured: structured?.data || null,
      structuredSource: structured?.source || null,
      ...(externalAction ? { externalAction } : {}),
      ...(retryUnsafe ? { retryUnsafe } : {}),
    };
  } finally {
    if (settingsFile) fs.rmSync(settingsFile, { force: true });
    if (isolatedCwd) fs.rmdirSync(isolatedCwd);
  }
}

module.exports = {
  HARNESS_SPECS,
  METERED_CREDENTIALS,
  getHarness,
  workerFallbackPaths,
  detectHarnesses,
  locateCodexDesktop,
  locateCodexDesktopCandidates,
  listLiveModels,
  extractStructuredOutput,
  runSubprocess,
  subscriptionEnvironment,
  runHarness,
};
