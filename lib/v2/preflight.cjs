"use strict";

const os = require("node:os");
const { installedBinaries } = require("../agent-auth.cjs");
const { buildSpawnPlan, olderThan, underTest } = require("../harness-registry.cjs");
const { openCodexServer } = require("../codex-sheet-transport.cjs");
const { getHarness, locateCodexDesktopCandidates, workerFallbackPaths, runSubprocess, subscriptionEnvironment } = require("./harnesses.cjs");
const { parseModelListing } = require("./model-catalog.cjs");
const { classifyProviderFailure } = require("./quota.cjs");

// These CLI floors support the metadata used below. The live listing is the model-specific check.
const MINIMUM_VERSIONS = Object.freeze({ claude: "2.1.318", codex: "0.147.0" });
const VERSION = /\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/;
const PROBE_TIMEOUT_MS = 8000;

function minimumVersion(spec) {
  return MINIMUM_VERSIONS[spec.id] || spec.version?.min;
}

async function runProbe(provider, binary, args, stdin = "") {
  if (underTest()) throw new Error("Live preflight probes are disabled during tests.");
  return runSubprocess(buildSpawnPlan(binary, args), {
    cwd: os.tmpdir(), stdin, env: subscriptionEnvironment(provider), timeoutMs: PROBE_TIMEOUT_MS,
  });
}

async function readCliVersion(binary, provider) {
  const result = await runProbe(provider, binary, ["--version"]);
  return result.code === 0 ? result.stdout : null;
}

function cliPaths(provider, platform, env, workspaceRoot) {
  const spec = getHarness(provider);
  return installedBinaries(spec.workerBinaries, { env, workspaceRoot,
    fallbackPaths: workerFallbackPaths(spec, os.homedir(), env, platform),
  });
}

async function resolveCliCandidates({ provider, cwd, workerPath }, {
  platform = process.platform, env = process.env,
  locateCandidates = cliPaths,
  locateDesktop = () => locateCodexDesktopCandidates({ env }),
  readVersion = readCliVersion,
} = {}) {
  const desktop = !workerPath && provider === "codex" && platform === "win32" ? await locateDesktop() : [];
  const paths = workerPath ? [workerPath] : [...desktop, ...await locateCandidates(provider, platform, env, cwd)];
  const candidates = new Set(paths.filter(Boolean));
  const versions = await Promise.all([...candidates].map(async workerPath => {
    try {
      const output = await readVersion(workerPath, provider);
      const version = VERSION.exec(String(output || ""))?.[0];
      return version ? { workerPath, version } : null;
    } catch { return null; }
  }));
  return versions.filter(Boolean).sort((a, b) => {
    if (olderThan(a.version, b.version)) return 1;
    if (olderThan(b.version, a.version)) return -1;
    const prerelease = Number(a.version.includes("-")) - Number(b.version.includes("-"));
    return prerelease || b.version.localeCompare(a.version, "en", { numeric: true });
  });
}

function isAuthFailure(provider, message) {
  return /\b(?:401|unauthenticated|invalid_grant)\b/i.test(message)
    || classifyProviderFailure(provider, message).kind === "auth_expired";
}

async function probeAuthStatus(context) {
  const { provider, now } = context;
  if (provider === "opencode") return true;
  if (provider === "codex") {
    const server = await context.codex();
    const { account } = await server.request("account/read", { refreshToken: false });
    if (!["chatgpt", "chatgptAuthTokens"].includes(account?.type)) return false;
    // The local account record alone does not prove the session still works on the server.
    await server.request("account/rateLimits/read");
    return true;
  }
  if (provider === "antigravity") {
    const result = await context.listing();
    if (result.code === 0 && parseModelListing(provider, result.stdout).length) return true;
    const output = `${result.stdout}\n${result.stderr}`;
    return getHarness(provider).status.parse(output, result.code) === false || isAuthFailure(provider, output) ? false : null;
  }
  const result = await context.command(["auth", "status"]);
  let status;
  try { status = JSON.parse(result.stdout); } catch { /* older CLIs may report failures as text */ }
  if (status?.loggedIn === false || (result.code !== 0 && isAuthFailure(provider, `${result.stdout}\n${result.stderr}`))) return false;
  if (result.code !== 0 || status?.loggedIn !== true) return null;
  if (status.authMethod !== "claude.ai" && status.authMethod !== "oauth_token") return false;
  if (!status.loginExpiresAt) return true;
  const expiry = typeof status.loginExpiresAt === "number" ? status.loginExpiresAt : Date.parse(status.loginExpiresAt);
  return Number.isFinite(expiry) ? expiry > now() : null;
}

async function probeModelAvailability(context) {
  const { provider, modelId, effort } = context;
  if (provider === "claude") {
    const requestId = "aios-preflight";
    const stdin = JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } }) + "\n";
    const result = await context.command([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--safe-mode", "--strict-mcp-config", "--no-session-persistence",
    ], stdin);
    const response = result.stdout.split(/\r?\n/).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).find(row => row?.type === "control_response" && row.response?.request_id === requestId)?.response;
    const models = response?.response?.models;
    if (result.code !== 0 || response?.subtype !== "success" || !Array.isArray(models)) {
      if (isAuthFailure(provider, `${result.stderr}\n${JSON.stringify(response?.error)}`)) throw Object.assign(new Error(), { authRejected: true });
      return null;
    }
    return models.some(row => {
      const matches = row?.resolvedModel === modelId || (row?.value === modelId
        && (!row.resolvedModel || /^(default|opus|sonnet|haiku|fable)$/.test(modelId)));
      return matches && (!effort || (row.supportsEffort !== false && Array.isArray(row.supportedEffortLevels)
        && row.supportedEffortLevels.includes(effort)));
    });
  }
  if (provider === "codex") {
    const server = await context.codex();
    const seen = new Set();
    let cursor;
    do {
      const page = await server.request("model/list", { includeHidden: true, cursor });
      if (!Array.isArray(page?.data)) return null;
      if (page.data.some(row => row?.model === modelId && (!effort || (Array.isArray(row.supportedReasoningEfforts)
        && row.supportedReasoningEfforts.some(level => level?.reasoningEffort === effort))))) return true;
      cursor = page.nextCursor;
      if (seen.has(cursor)) return null;
      seen.add(cursor);
    } while (cursor);
    return false;
  }
  const result = await context.listing();
  return result.code === 0 ? parseModelListing(provider, result.stdout).includes(modelId) : null;
}

function createPreflight({ store, resolveCli = resolveCliCandidates, probeAuth = probeAuthStatus,
  probeModel = probeModelAvailability, command = runProbe, openCodex = openCodexServer,
  notify = () => {}, now = Date.now } = {}) {
  async function blockAuth({ provider, taskId = null }) {
    const message = `Sign in to ${getHarness(provider).label} before starting another run.`;
    if (store.blockProviderAuth(provider, message)) {
      try { await notify({ type: "provider_auth_blocked", provider, taskId, message, at: now() }); }
      catch { /* the persisted block still prevents dispatch */ }
    }
    return { ok: false, code: "AUTH_REQUIRED", message };
  }

  function authBlock(provider) {
    const quota = store.getQuota(provider);
    return quota.status === "auth_expired" ? { ok: false, code: "AUTH_REQUIRED", message: quota.reason } : null;
  }

  async function checkCli(cli, { spec, provider, modelId, effort, taskId, signal, reject }) {
    let server;
    let listing;
    const runCommand = (args, stdin) => command(provider, cli.workerPath, args, stdin);
    const context = {
      ...cli, provider, modelId, effort, now,
      command: runCommand,
      async codex() {
        server ||= openCodex(cli.workerPath, {
          cwd: os.tmpdir(), timeoutMs: PROBE_TIMEOUT_MS, experimentalApi: true,
          env: { ...process.env, ...subscriptionEnvironment(provider) },
        });
        await server.ready;
        return server;
      },
      listing: () => listing ||= runCommand(spec.listModelsArgs),
    };
    let checkingAuth = true;
    const observedAuth = store.getQuota(provider);
    try {
      const auth = await probeAuth(context);
      signal?.throwIfAborted();
      if (auth === false) return await blockAuth({ provider, taskId });
      if (auth !== true) return reject("AUTH_CHECK_FAILED", "could not verify the current sign-in.");
      checkingAuth = false;
      const available = await probeModel(context);
      signal?.throwIfAborted();
      if (observedAuth.status === "auth_expired") store.clearProviderAuth(provider, observedAuth.observedAt);
      if (available === false) return reject("MODEL_UNSUPPORTED", `does not list ${modelId} at the requested effort.`);
      if (available !== true) return reject("MODEL_CHECK_FAILED", `could not verify availability for ${modelId}.`);
      return authBlock(provider) || { ok: true, ...cli, confirm: () => authBlock(provider) };
    } catch (error) {
      signal?.throwIfAborted();
      const details = error?.rpcMessage || "";
      if (error?.authRejected || isAuthFailure(provider, details)) {
        return await blockAuth({ provider, taskId });
      }
      return checkingAuth ? reject("AUTH_CHECK_FAILED", "could not verify the current sign-in.")
        : reject("MODEL_CHECK_FAILED", `could not verify availability for ${modelId}.`);
    } finally {
      server?.close();
    }
  }

  async function check({ provider, modelId, effort, cwd, workerPath, taskId, signal, blockConnectors = false }) {
    const spec = getHarness(provider);
    if (!spec || !modelId) return { ok: false, code: "MODEL_UNSUPPORTED", message: "No exact worker model is configured." };
    const reject = (code, detail) => ({ ok: false, code, message: `${spec.label} ${detail}` });
    signal?.throwIfAborted();
    let candidates;
    try { candidates = await resolveCli({ provider, cwd, workerPath, modelId }); } catch { /* reported as unavailable */ }
    signal?.throwIfAborted();
    const minimum = minimumVersion(spec);
    let failure;
    for (const cli of [candidates].flat()) {
      if (!cli?.workerPath || !VERSION.test(cli.version)) continue;
      if (minimum && olderThan(cli.version, minimum)) {
        failure ||= reject("CLI_OUTDATED", `requires CLI ${minimum} or newer for preflight.`);
        continue;
      }
      if (blockConnectors && spec.dispatchHelp) {
        const { args, flags } = spec.dispatchHelp;
        const help = await command(provider, cli.workerPath, args).catch(() => null);
        signal?.throwIfAborted();
        if (help?.code !== 0 || !flags.every(flag => help.stdout?.includes(flag))) {
          failure ||= reject("CLI_UNSUPPORTED", "does not advertise the required dispatcher isolation flags.");
          continue;
        }
      }
      const result = await checkCli(cli, { spec, provider, modelId, effort, taskId, signal, reject });
      if (result.ok || result.code === "AUTH_REQUIRED") return result;
      failure ||= result;
    }
    return authBlock(provider) || failure || reject("CLI_UNAVAILABLE", "has no CLI with a verified version.");
  }

  return { check, blockAuth };
}

module.exports = { createPreflight, resolveCliCandidates };
