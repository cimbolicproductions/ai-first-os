"use strict";

const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { locateBinary } = require("./agent-auth.cjs");
const { findHarness, buildSpawnPlan, stopProcessTree, ownGroup, underTest } = require("./harness-registry.cjs");

const TIMEOUT_MS = 30000;
const IDLE_MS = 8000;

function unavailable(code = "SHEET_CONNECTION") {
  return Object.assign(new Error("I couldn’t reach your Google Sheet. Check Google Drive in your signed-in Codex account and try again."), { code });
}

function openCodexServer(codex, { env = process.env, cwd, timeoutMs = TIMEOUT_MS, experimentalApi = false } = {}) {
  // A test never reaches the owner's real Google account.
  if (underTest()) throw unavailable("TEST_RUN");
  if (!codex) throw unavailable("CODEX_MISSING");
  const plan = buildSpawnPlan(codex, ["app-server", "--stdio"]);
  const child = spawn(plan.file, plan.args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], ...ownGroup(), ...plan.options });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  child.stderr.resume();

  function close() {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(unavailable());
    }
    pending.clear();
    lines.close();
    child.stdin.end();
    stopProcessTree(child);
  }

  const write = message => child.stdin.write(JSON.stringify(message) + "\n");
  function request(method, params) {
    if (closed) return Promise.reject(unavailable());
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(unavailable("SHEET_TIMEOUT")); close(); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      write({ id, method, params });
    });
  }

  lines.on("line", line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object") return;
    if (message.method && message.id !== undefined) {
      write({ id: message.id, error: { code: -32601, message: "Interactive requests are unavailable." } });
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(Object.assign(unavailable("SHEET_CONNECTOR_RPC"), {
      rpcMessage: typeof message.error.message === "string" ? message.error.message : "",
    }));
    else entry.resolve(message.result);
  });
  child.once("error", close);
  child.once("close", close);
  child.stdin.on("error", close);

  const ready = (async () => {
    await request("initialize", { clientInfo: { name: "ai-first-os", version: "1.0" }, capabilities: { experimentalApi } });
    write({ method: "initialized" });
  })().catch(error => { close(); throw error; });
  return { ready, request, close, isClosed: () => closed };
}

function createCodexSheetClient(resolveBinary = () => locateBinary(findHarness("codex").worker.binaries)) {
  let connection;
  let idle;
  let active = 0;

  return async function callGoogleDrive(tool, args) {
    clearTimeout(idle);
    if (!connection || connection.server.isClosed()) {
      const server = openCodexServer(resolveBinary(), { experimentalApi: true });
      const thread = server.ready.then(async () => {
        const result = await server.request("thread/start", { ephemeral: true, sandbox: "read-only", approvalPolicy: "never" });
        if (!result?.thread?.id || result.thread.path !== null) throw unavailable("SHEET_CONTEXT");
        return result.thread.id;
      }).catch(error => { server.close(); throw error; });
      connection = { server, thread };
    }
    const { server, thread } = connection;
    active++;
    try {
      const threadId = await thread;
      const result = await server.request("mcpServer/tool/call", {
        threadId, server: "codex_apps", tool: "google_drive." + tool, arguments: args,
      });
      const data = result?.structuredContent;
      if (result?.isError || !data || data.error || data.error_code) throw unavailable("SHEET_CONNECTOR_TOOL");
      return data;
    } finally {
      active--;
      if (!active) {
        idle = setTimeout(() => server.close(), IDLE_MS);
        idle.unref();
      }
    }
  };
}

const callGoogleDrive = createCodexSheetClient();

const valueCell = stringValue => ({ userEnteredValue: { stringValue } });
const archivedCell = value => typeof value === "number" ? { userEnteredValue: { numberValue: value } }
  : typeof value === "boolean" ? { userEnteredValue: { boolValue: value } } : valueCell(String(value ?? ""));

function rangeValues(data) {
  if (Array.isArray(data?.values)) return data.values;
  if (data?.range && data.majorDimension === "ROWS" && data.values == null) return [];
  throw unavailable("SHEET_RESPONSE");
}

function createCodexSheetTransport({ boardId }, call = callGoogleDrive) {
  const request = (tool, args) => call(tool, { spreadsheet_id: boardId, ...args });
  const batch = requests => request("batch_update_spreadsheet", { requests });
  return {
    getMetadata: () => request("get_spreadsheet_metadata", {}),
    readRange: async (sheet_name, range) => rangeValues(await request("get_spreadsheet_range", { sheet_name, range })),
    async readRanges(ranges) {
      const data = await request("get_spreadsheet_ranges", { ranges });
      if (!Array.isArray(data?.valueRanges) || data.valueRanges.length !== ranges.length) throw unavailable("SHEET_RESPONSE");
      return data.valueRanges.map(rangeValues);
    },
    appendRows: (sheetId, rows) => batch([{ appendCells: {
      sheetId, rows: rows.map(row => ({ values: row.map(valueCell) })), fields: "userEnteredValue",
    } }]),
    moveRows(fromSheetId, toSheetId, rows) {
      // A single Sheets batch applies the append and all deletions together.
      const deletes = rows.map(({ number }) => number).sort((a, b) => b - a).map(number => ({
        deleteDimension: { range: { sheetId: fromSheetId, dimension: "ROWS", startIndex: number - 1, endIndex: number } },
      }));
      return batch([{ appendCells: {
        sheetId: toSheetId, rows: rows.map(({ values }) => ({ values: values.map(archivedCell) })), fields: "userEnteredValue",
      } }, ...deletes]);
    },
    updateCells: (sheetId, rowIndex, cells) => batch(cells.map(({ column, value }) => ({ updateCells: {
      range: { sheetId, startRowIndex: rowIndex, endRowIndex: rowIndex + 1, startColumnIndex: column, endColumnIndex: column + 1 },
      rows: [{ values: [valueCell(value)] }], fields: "userEnteredValue",
    } }))),
  };
}

module.exports = { openCodexServer, createCodexSheetClient, createCodexSheetTransport, callGoogleDrive };
