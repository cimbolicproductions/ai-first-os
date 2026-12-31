"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { generateKeyPairSync, verify } = require("node:crypto");
const test = require("node:test");
const { createGoogleSheetsTransport, loadGoogleSheetsCredential } = require("../../lib/google-sheets-transport.cjs");
const { readDispatchBoard, readBoardStatus, readBoardTask } = require("../../lib/v2/board-status.cjs");

const boardId = "fixture-board";
const credential = { type: "authorized_user", client_id: "fixture-id", client_secret: "fixture-secret", refresh_token: "fixture-refresh" };
const header = ["ID", "Task", "To", "Status", "Latest note", "Order", "From", "Updated", "Created", "Spec file"];
const task = ["P7", "Verify payload", "Codex", "Open", "Line one\nLine two", 3, "Juno", "", "", "plan.md"];
const tab = (title, rowCount, columnCount = 10) => ({ properties: { title, gridProperties: { rowCount, columnCount } } });
const metadata = rowCount => ({ sheets: [tab("Tasks", rowCount)] });
const values = (range, rows) => Response.json({ range, ...(rows ? { values: rows } : {}) });
const noMcp = () => assert.fail("Unexpected Codex MCP call");

function fakeGoogle(sheets, options = {}) {
  const requests = [];
  const delays = [];
  const tokenRequests = [];
  const directSheets = createGoogleSheetsTransport({
    credential, wait: async delay => delays.push(delay), random: () => 0, ...options,
    async fetchImpl(url, request) {
      const parsed = new URL(url);
      assert.equal(request.redirect, "error");
      if (parsed.hostname === "oauth2.googleapis.com") {
        assert.equal(parsed.pathname, "/token");
        assert.equal(request.method, "POST");
        tokenRequests.push(request.body);
        return Response.json({ access_token: `fixture-access-${tokenRequests.length}`, expires_in: 3600 });
      }
      assert.equal(parsed.hostname, "sheets.googleapis.com");
      assert.equal(request.method ?? "GET", "GET");
      assert.equal(request.headers.authorization, `Bearer fixture-access-${tokenRequests.length}`);
      assert.ok(parsed.pathname.startsWith(`/v4/spreadsheets/${boardId}`));
      requests.push(parsed);
      return sheets(parsed);
    },
  });
  return { directSheets, requests, delays, tokenRequests };
}

test("direct Tasks reads project A–J, page past empty ranges, and reuse the OAuth token", async () => {
  const f = fakeGoogle(url => {
    if (!url.pathname.includes("/values/")) {
      assert.equal(url.searchParams.get("fields"), "sheets(properties(title,gridProperties(rowCount,columnCount)))");
      return Response.json(metadata(2001));
    }
    assert.equal(url.searchParams.get("majorDimension"), "ROWS");
    assert.equal(url.searchParams.get("fields"), "range,values");
    const range = decodeURIComponent(url.pathname.split("/values/")[1]);
    if (range === "'Tasks'!A1:J500") return values(range, [header, task]);
    if (range === "'Tasks'!A2001:J2001") return values(range, [["P8", "Last task", "Juno", "Open"]]);
    return values(range);
  });
  const board = { boardId, directSheets: f.directSheets, callGoogleDrive: noMcp };
  const { tasks, limited } = await readDispatchBoard(board);
  assert.equal(limited, false);
  assert.deepEqual(tasks.map(entry => entry.id), ["P7", "P8"]);
  assert.equal(tasks[0].specFile, "plan.md");
  assert.equal(tasks[0].from, "Juno");
  assert.equal(tasks[0].resultRecipient, "Juno");
  assert.equal(tasks[0].notes, "Line one\nLine two");
  assert.equal(tasks[0].order, 3);
  assert.deepEqual(f.requests.slice(1).map(url => decodeURIComponent(url.pathname.split("/values/")[1])), [
    "'Tasks'!A1:J500", "'Tasks'!A501:J1000", "'Tasks'!A1001:J1500", "'Tasks'!A1501:J2000", "'Tasks'!A2001:J2001",
  ]);
  assert.match(await readBoardStatus(board), /2 open or in progress/);
  assert.deepEqual(f.tokenRequests.map(body => body.get("grant_type")), ["refresh_token"]);
});

test("dispatcher reads multiline handoff fields from notes and supports dedicated columns", async () => {
  const notes = [
    "Project: Example project",
    "Spec:",
    "- Review the latest report.",
    "Acceptance criteria:",
    "- Flag all incomplete entries.",
    "Result recipient: Example owner",
  ].join("\n");
  const first = ["P9", "Review report", "Gemini", "Open", notes];
  const second = ["P10", "Project: Older project. Review notes. [Project: Third project]", "Claude", "Open", "Spec: Old instructions", 2, "", "", "", "plan.md",
    "Second project", "Use the new instructions.", "List open questions.", "Second owner", true];
  const headers = [...header, "Project", "Spec text", "Acceptance criteria", "Result recipient", "Trial"];
  const callGoogleDrive = async (tool, args) => {
    if (tool === "get_spreadsheet_metadata") return { sheets: [tab("Tasks", 3, headers.length)] };
    assert.equal(tool, "get_spreadsheet_range");
    assert.equal(args.range, "A1:O3");
    return { values: [headers, first, second] };
  };
  const { tasks } = await readDispatchBoard({ boardId, callGoogleDrive });
  assert.deepEqual(tasks.map(({ project, specFile, specText, acceptanceCriteria, resultRecipient, flags }) =>
    ({ project, specFile, specText, acceptanceCriteria, resultRecipient, flags })), [
    { project: "Example project", specFile: undefined, specText: "- Review the latest report.",
      acceptanceCriteria: "- Flag all incomplete entries.", resultRecipient: "Example owner", flags: "" },
    { project: "Second project", specFile: "plan.md", specText: "Use the new instructions.",
      acceptanceCriteria: "List open questions.", resultRecipient: "Second owner", flags: "trial" },
  ]);
});

test("a blank handoff heading cannot consume text from a different notes cell", async () => {
  const headers = [...header, "Notes"];
  const row = ["P9", "Review report", "Gemini", "Open", "Acceptance criteria:", 2, "", "", "", "", "Owner's general notes."];
  const callGoogleDrive = async tool => tool === "get_spreadsheet_metadata"
    ? { sheets: [tab("Tasks", 2, headers.length)] } : { values: [headers, row] };
  const { tasks: [task] } = await readDispatchBoard({ boardId, callGoogleDrive });
  assert.equal(task.acceptanceCriteria, undefined);
  assert.match(task.notes, /Owner's general notes/);
});

test("the dispatcher rejects a grid with competing To columns", async () => {
  const headers = [...header, "To"];
  const callGoogleDrive = async tool => tool === "get_spreadsheet_metadata"
    ? { sheets: [tab("Tasks", 1, headers.length)] } : { values: [headers] };
  await assert.rejects(readDispatchBoard({ boardId, callGoogleDrive }), { code: "BOARD_HEADERS_MISSING" });
});

test("a direct task lookup searches the archive past row 2000 and includes Done columns K-N", async () => {
  const f = fakeGoogle(url => {
    if (!url.pathname.includes("/values/")) return Response.json({ sheets: [tab("Tasks", 2), tab("Done", 2001, 26)] });
    const range = decodeURIComponent(url.pathname.split("/values/")[1]);
    if (range === "'Tasks'!A1:J2") return values(range, [header, task]);
    if (range === "'Done'!A1:N500") return values(range, [[...header, "What was asked", "What was completed", "Done by", "Completed in CT"]]);
    if (range === "'Done'!A2001:N2001") return values(range, [["P8", "Archived work", "Codex", "Done", "", "", "", "", "", "",
      "Check the release notes", "Flagged three gaps", "Claude", "12/30/2026, 08:04:05 PM CST"]]);
    return values(range);
  });
  assert.match(await readBoardTask({ boardId, directSheets: f.directSheets, callGoogleDrive: noMcp, taskId: "P8" }),
    /Done.*\nArchived work[\s\S]*Check the release notes[\s\S]*Flagged three gaps[\s\S]*Claude[\s\S]*12\/30\/2026, 08:04:05 PM CST/);
  assert.deepEqual(f.requests.filter(url => url.pathname.includes("/values/")).map(url => decodeURIComponent(url.pathname.split("/values/")[1])), [
    "'Tasks'!A1:J2", "'Done'!A1:N500", "'Done'!A501:N1000", "'Done'!A1001:N1500", "'Done'!A1501:N2000", "'Done'!A2001:N2001",
  ]);
});

test("rate limits, quota errors and transient transport errors back off on the same page", async () => {
  let pageAttempts = 0;
  const f = fakeGoogle(url => {
    if (!url.pathname.includes("/values/")) return Response.json(metadata(2));
    pageAttempts++;
    if (pageAttempts === 1) return Response.json({}, { status: 429 });
    if (pageAttempts === 2) return Response.json({ error: { errors: [{ reason: "quotaExceeded" }] } }, { status: 403 });
    if (pageAttempts === 3) throw new TypeError("Transport reset");
    return values("'Tasks'!A1:J2", [header, task]);
  });
  const { tasks } = await readDispatchBoard({ boardId, directSheets: f.directSheets, callGoogleDrive: noMcp });
  assert.deepEqual(tasks.map(entry => entry.id), ["P7"]);
  assert.deepEqual(f.delays, [1000, 2000, 4000]);
  assert.equal(new Set(f.requests.slice(1).map(url => url.href)).size, 1);
});

test("missing credentials and exhausted direct reads fall back to a complete MCP snapshot", async () => {
  const f = fakeGoogle(url => {
    if (!url.pathname.includes("/values/")) return Response.json(metadata(501));
    if (decodeURIComponent(url.pathname).endsWith("A1:J500")) return values("'Tasks'!A1:J500", [header, task]);
    return Response.json({}, { status: 503, headers: { "retry-after": "3" } });
  });
  const mcpCalls = [];
  const callGoogleDrive = async (tool, args) => {
    mcpCalls.push(tool);
    if (tool === "get_spreadsheet_metadata") return metadata(2);
    assert.equal(tool, "get_spreadsheet_range");
    assert.equal(args.range, "A1:J2");
    return { values: [header, ["P9", "Fallback result", "Claude", "Open"]] };
  };
  for (const directSheets of [createGoogleSheetsTransport(), f.directSheets]) {
    const { tasks } = await readDispatchBoard({ boardId, directSheets, callGoogleDrive });
    assert.deepEqual(tasks.map(entry => entry.id), ["P9"]);
  }
  assert.deepEqual(f.delays, [3000, 3000, 4000]);
  assert.equal(f.requests.filter(url => decodeURIComponent(url.pathname).endsWith("A501:J501")).length, 4);
  assert.deepEqual(mcpCalls, ["get_spreadsheet_metadata", "get_spreadsheet_range", "get_spreadsheet_metadata", "get_spreadsheet_range"]);
});

test("a usable direct connection with an invalid Tasks header fails closed", async () => {
  const f = fakeGoogle(url => url.pathname.includes("/values/")
    ? values("'Tasks'!A1:J2", [header.slice(0, -1), task]) : Response.json(metadata(2)));
  await assert.rejects(readDispatchBoard({ boardId, directSheets: f.directSheets, callGoogleDrive: noMcp }), { code: "BOARD_HEADERS_MISSING" });
  assert.deepEqual(f.delays, []);
});

test("a direct access error omits the upstream response and credential details", async () => {
  const f = fakeGoogle(() => Response.json({ error: { message: "Synthetic credential detail" } }, { status: 403 }));
  await assert.rejects(f.directSheets.forBoard(boardId).getMetadata(), error => {
    assert.deepEqual({ ...error }, { code: "GOOGLE_SHEETS_UNAVAILABLE", status: 403 });
    assert.equal(error.message, "Direct Google Sheets access is unavailable.");
    return true;
  });
  assert.deepEqual(f.delays, []);
});

test("credential discovery supports explicit paths, environment paths and the local ADC file", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-sheets-adc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "application_default_credentials.json");
  fs.writeFileSync(file, JSON.stringify(credential));
  assert.deepEqual(loadGoogleSheetsCredential({ credentialsFile: file, env: {} }), credential);
  assert.deepEqual(loadGoogleSheetsCredential({ env: { GOOGLE_APPLICATION_CREDENTIALS: file } }), credential);
  assert.deepEqual(loadGoogleSheetsCredential({ env: { CLOUDSDK_CONFIG: dir } }), credential);
  assert.equal(loadGoogleSheetsCredential({ credentialsFile: `${file}.missing`, env: {} }), null);
});

test("an existing service account requests only the Sheets read scope", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceAccount = { type: "service_account", client_email: "sheets@example.test", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };
  const f = fakeGoogle(() => Response.json(metadata(1)), { credential: serviceAccount });
  await f.directSheets.forBoard(boardId).getMetadata();
  const [form] = f.tokenRequests;
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [jwtHeader, claims, signature] = form.get("assertion").split(".");
  assert.equal(JSON.parse(Buffer.from(claims, "base64url")).scope, "https://www.googleapis.com/auth/spreadsheets.readonly");
  assert.ok(verify("RSA-SHA256", Buffer.from(`${jwtHeader}.${claims}`), publicKey, Buffer.from(signature, "base64url")));
});
