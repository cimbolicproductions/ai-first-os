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
const { readDispatchBoard, writeDispatchFailure, writeDispatchBadHandoffs, archiveDispatchRows } = require("../../lib/v2/board-status.cjs");

const handoff = {
  project: "Example project",
  specText: "Read the current release notes.",
  acceptanceCriteria: "List the open issues.",
  resultRecipient: "Owner",
};
const handoffNote = [
  `Project: ${handoff.project}`,
  `Spec: ${handoff.specText}`,
  `Acceptance criteria: ${handoff.acceptanceCriteria}`,
  `Result recipient: ${handoff.resultRecipient}`,
].join("\n");
const row = (id, overrides = {}) => ({
  id: `P${id}`, title: `Review item ${id}`, assignee: "Gemini", status: "Open", order: id, ...handoff, ...overrides,
});

async function discoverAndDispatch(dispatcher) {
  await dispatcher.tick();
  await dispatcher.tick();
}

function fixture(t, tasks, { mode = "live", preflight, launch, isAlive = () => false, readBoard, writeBoardFailure, writeBoardBadHandoffs, writeBoardArchive } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-dispatch-test-"));
  const dbPath = path.join(dir, "os.db");
  let at = Date.parse("2026-11-01T05:05:00Z");
  let store;
  let up;
  const checks = [];
  const launches = [];
  const now = () => at;
  const workspace = fs.mkdtempSync(path.join(dir, "project-"));
  const profile = {
    projects: [{ name: handoff.project, path: workspace }],
    dispatcher: { mode, models: { antigravity: { modelId: "example-model" } }, junoEnabled: true },
  };
  function reopen() {
    store?.close();
    store = createStore({ dbPath, now });
    const queue = createDispatchQueue(store.db, now);
    const dispatcher = createDispatcher({
      store, getProfile: () => profile, boardId: "fixture-board",
      readBoard: readBoard || (async () => ({ tasks, limited: false })), writeBoardFailure, writeBoardBadHandoffs, now,
      writeBoardArchive,
      preflight: { check: async details => {
        checks.push(details);
        return preflight ? preflight(details) : { ok: true, workerPath: "fake-worker" };
      } },
      async launchLocal(runId) {
        launches.push(runId);
        if (launch) return launch({ queue, runId, now });
        await runLocalDispatch({ queue, runId, pid: 123, runner: async ({ onSpawn }) => {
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
  return { get up() { return up; }, profile, dbPath, workspace, checks, launches, reopen, jump: ms => { at += ms; }, now };
}

function realLayoutBoard(rows, { beforeRowRead, onWrite, extraColumns = [] } = {}) {
  const headers = ["ID", "Task", "To", "Status", "Latest note", "Order", "From", "Updated", "Created", "Spec file"];
  const tabs = {
    Tasks: { sheetId: 14, cells: [[...headers, ...extraColumns], ...rows] },
    Done: { sheetId: 15, cells: [[...headers, "What was asked", "What was completed", "Done by", "Completed in CT"]] },
  };
  const writes = [];
  const boardId = "fixture-board";
  function readRange({ sheet_name, range }) {
    const [, start, last, end] = /^A(\d+):([A-Z])(\d+)$/.exec(range);
    return { values: tabs[sheet_name].cells.slice(Number(start) - 1, Number(end))
      .map(row => row.slice(0, last.charCodeAt(0) - 64)) };
  }
  async function callGoogleDrive(tool, args) {
    assert.equal(args.spreadsheet_id, boardId);
    if (tool === "get_spreadsheet_metadata") return { sheets: Object.entries(tabs).map(([title, { sheetId, cells }]) => ({
      properties: { title, sheetId, gridProperties: { rowCount: cells.length, columnCount: cells[0].length } },
    })) };
    if (tool === "get_spreadsheet_range") {
      if (args.sheet_name === "Tasks" && !args.range.startsWith("A1:")) beforeRowRead?.(tabs.Tasks.cells, [args.range]);
      return readRange(args);
    }
    if (tool === "get_spreadsheet_ranges") {
      beforeRowRead?.(tabs.Tasks.cells, args.ranges.filter(range => range.sheet_name === "Tasks").map(range => range.range));
      return { valueRanges: args.ranges.map(readRange) };
    }
    assert.equal(tool, "batch_update_spreadsheet");
    const [{ appendCells }, ...deletes] = args.requests;
    assert.equal(appendCells.sheetId, 15);
    assert.equal(appendCells.fields, "userEnteredValue");
    assert.equal(appendCells.rows.length, deletes.length);
    writes.push(args.requests);
    onWrite?.();
    for (const { values } of appendCells.rows) tabs.Done.cells.push(values.map(({ userEnteredValue }) =>
      userEnteredValue.stringValue ?? userEnteredValue.numberValue ?? userEnteredValue.boolValue));
    for (const { deleteDimension: { range } } of deletes) {
      assert.deepEqual({ ...range, startIndex: undefined, endIndex: undefined },
        { sheetId: 14, dimension: "ROWS", startIndex: undefined, endIndex: undefined });
      assert.equal(range.endIndex, range.startIndex + 1);
      tabs.Tasks.cells.splice(range.startIndex, 1);
    }
    return {};
  }
  const board = { boardId, callGoogleDrive };
  return { ...board, tabs, writes, readBoard: options => readDispatchBoard({ ...board, ...options }),
    writeBoardArchive: options => archiveDispatchRows({ ...board, ...options }) };
}

test("default shadow validates A-J handoffs with title markers, aliases, From and implicit criteria", async t => {
  const board = realLayoutBoard([
    ["P1", "Project: sample-3.0 (sample.test). URGENT Spec A: Return a list of regressions.", "Gemini", "Open", "", 1, "Owner"],
    ["P271", "Client | Review and revise the report. Return the revision here for Codex QA. [Project: example-site]", "Codex", "Open", "", 2, "Juno", "", "", "plan.md"],
    ["P3", "Project: sample-3.0. Review the report. [Project: other-site]", "Gemini", "Open", "Spec: List errors.", 3, "Owner"],
    ["P4", "Project: sample-3.0; [Project: example-site] Review the report.", "Gemini", "Open", "Spec: List errors.\nResult recipient: QA", 4, "Owner"],
    ["P5", "Review the report and list errors.", "Gemini", "Open", "Project: example-site", 5, "Owner"],
    ["P6", "", "Gemini", "Open", "Project: example-site", 6, "Owner", "", "", "plan.md"],
    ["P7", "Project: sample-3.0", "Gemini", "Done", "Review delivered.", 7, "Owner"],
    ["P8", "Project: sample-3.0\nRevision", "Gemini", "Open", "", 8, "Owner", "", "", "plan.md"],
    ["P9", "Revision [Project: sample-3.0]", "Gemini", "Open", "Spec: List errors.", 9, "Owner"],
  ]);
  const f = fixture(t, [], { ...board, writeBoardFailure: () => assert.fail("Shadow wrote a failure"),
    writeBoardBadHandoffs: () => assert.fail("Shadow wrote a validation note") });
  delete f.profile.dispatcher.mode;
  f.profile.projects[0].aliases = ["sample-3.0", "example-site"];
  f.profile.projects.push({ name: "Other", aliases: ["other-site"], path: f.workspace });
  fs.writeFileSync(path.join(f.workspace, "plan.md"), "Return the edited report for QA.");
  const { tasks } = await board.readBoard({});
  assert.equal(tasks[0].project, "sample-3.0");
  assert.equal(tasks[1].project, "example-site");
  assert.equal(tasks[1].from, "Juno");
  assert.equal(tasks[1].resultRecipient, "Juno");
  assert.equal(tasks[3].resultRecipient, "QA");
  assert.equal(tasks[6].project, "sample-3.0");
  await discoverAndDispatch(f.up.dispatcher);
  const { mode, lastPoll, jobs, starts } = f.up.dispatcher.status();
  assert.equal(mode, "shadow");
  assert.deepEqual(lastPoll.decisions.map(({ id, reason, validationErrors }) => [id, reason, validationErrors]), [
    ["P1", "would_dispatch", undefined], ["P271", "would_dispatch", undefined], ["P3", "bad_handoff", ["ambiguous_project"]],
    ["P4", "would_dispatch", undefined], ["P5", "bad_handoff", ["missing_spec"]], ["P6", "missing_task", undefined],
    ["P7", "not_open", undefined], ["P8", "would_dispatch", undefined], ["P9", "would_dispatch", undefined],
  ]);
  assert.deepEqual([jobs.length, starts, f.checks.length, f.launches.length, board.writes.length], [0, 0, 0, 0, 0]);
});

test("project fields cannot hide conflicting, protected, held or trial handoffs", async t => {
  const board = realLayoutBoard([
    ["P1", "Project: main. Review notes. [Project: other]", "Gemini", "Open", "Spec: Review notes.", 1, "Owner", "", "", "", "main"],
    ["P2", "Project: main. Review notes. [Project: protected-alias]", "Gemini", "Done", "Finished.", 2, "Owner", "", "", "", "main"],
    ["P3", "Project: main. Hold until the report arrives.", "Gemini", "Open", "Spec: Review notes.", 3, "Owner"],
    ["P4", "Project: main. Trial: Review notes.", "Gemini", "Open", "Spec: Review notes.", 4, "Owner"],
    ["P5", "Project: main. Review notes.", "Gemini", "Open", "Project: other\nSpec: Review notes.", 5, "Owner"],
    ["P6", "Project: main.\nResult recipient: Owner", "Gemini", "Open", "Spec: Review notes.", 6, "Owner"],
    ["P7", "Project: main. Revision", "Gemini", "Open", "", 7, "Owner", "", "", "empty.md"],
  ], { extraColumns: ["Project"] });
  const f = fixture(t, [], { ...board, mode: "shadow" });
  f.profile.projects[0].aliases = ["main"];
  f.profile.projects.push({ name: "Other", path: f.workspace },
    { name: ["Rent", "Washers", "SA"].join(""), aliases: ["protected-alias"], path: f.workspace });
  fs.writeFileSync(path.join(f.workspace, "empty.md"), "");
  await f.up.dispatcher.tick();
  const { lastPoll } = f.up.dispatcher.status();
  assert.deepEqual(lastPoll.decisions.map(({ id, reason }) => [id, reason]), [
    ["P1", "bad_handoff"], ["P2", "excluded_project"], ["P3", "held"],
    ["P5", "bad_handoff"], ["P6", "bad_handoff"], ["P7", "bad_handoff"],
  ]);
  assert.deepEqual(lastPoll.backlog.map(({ id, reason }) => [id, reason]), [["P4", "trial"]]);
  assert.deepEqual(lastPoll.decisions[0].validationErrors, ["ambiguous_project"]);
  assert.deepEqual(lastPoll.decisions[3].validationErrors, ["ambiguous_project"]);
  assert.deepEqual(board.writes, []);
});

test("live Rule 14 moves completed and canceled rows with Central Time and skips protected rows", async t => {
  const protectedName = ["Rent", "Washers", "SA"].join("");
  const completed = ["P1", "Review the report", "Codex", "Completed", "Sent the revised report.", 1, "Owner", "Dec 31", "Dec 30", "plan.md"];
  const canceled = ["P2", "Review the old report", "Claude", "Cancelled", "The report was superseded.", 2, "Owner"];
  const protectedRow = ["P3", `Review report [Project: ${protectedName}]`, "Codex", "Done"];
  const protectedAlias = ["P4", "Project: protected-alias. Update report.", "Codex", "Canceled"];
  const open = ["P5", "Remain open", "Juno", "Waiting on Dom"];
  const board = realLayoutBoard([completed, protectedRow, canceled, protectedAlias, open]);
  const f = fixture(t, [], board);
  f.profile.projects.push({ name: protectedName, aliases: ["protected-alias"], path: f.workspace });
  await f.up.dispatcher.tick();
  assert.deepEqual(board.tabs.Tasks.cells.slice(1), [protectedRow, protectedAlias, open]);
  assert.deepEqual(board.tabs.Done.cells.slice(1), [
    [...completed, completed[1], completed[4], "Codex", "11/01/2026, 12:05:00 AM CDT"],
    [...canceled, "", "", "", canceled[1], canceled[4], "Claude", "11/01/2026, 12:05:00 AM CDT"],
  ]);
  assert.deepEqual(f.up.dispatcher.status().lastPoll.archiveWriteErrors, []);
  await f.up.dispatcher.tick();
  assert.equal(board.writes.length, 1);
  assert.equal(f.launches.length, 0);
});

test("archive retries a read failure and rechecks row changes before writing", async t => {
  let failOnce = true;
  const board = realLayoutBoard([
    ["P1", "Review report", "Claude", "Done"], ["P2", "Cancel a review", "Codex", "Canceled"],
  ], { beforeRowRead(rows) {
    if (failOnce) {
      failOnce = false;
      throw Object.assign(new Error("Synthetic read failure"), { code: "SHEET_TIMEOUT" });
    }
    if (rows[2]) rows[2][3] = "Waiting on Dom";
  } });
  const f = fixture(t, [], board);
  f.jump(Date.parse("2026-12-31T02:04:05Z") - f.now());
  await f.up.dispatcher.tick();
  assert.deepEqual(board.tabs.Tasks.cells.slice(1).map(row => row[0]), ["P1", "P2"]);
  assert.equal(board.tabs.Done.cells.length, 1);
  const { archiveWriteErrors } = f.up.dispatcher.status().lastPoll;
  assert.deepEqual(Object.fromEntries(archiveWriteErrors.map(({ id, code }) => [id, code])),
    { P1: "SHEET_TIMEOUT", P2: "SHEET_TIMEOUT" });
  await f.up.dispatcher.tick();
  assert.deepEqual(board.tabs.Tasks.cells.slice(1).map(row => row[0]), ["P2"]);
  assert.equal(board.tabs.Done.cells[1][13], "12/30/2026, 08:04:05 PM CST");
  assert.deepEqual(f.up.dispatcher.status().lastPoll.archiveWriteErrors, [{ id: "P2", code: "BOARD_ROW_UNAVAILABLE" }]);
});

test("an unconfirmed archive write stays held across restarts", async t => {
  const board = realLayoutBoard([["P1", "Review report", "Claude", "Done"]], {
    onWrite() { throw Object.assign(new Error("Synthetic write failure"), { code: "SHEET_TIMEOUT" }); },
  });
  const f = fixture(t, [], board);
  await f.up.dispatcher.tick();
  board.tabs.Tasks.cells.push(["P2", "Another complete review", "Codex", "Done"]);
  const { dispatcher } = f.reopen();
  await dispatcher.tick();
  assert.equal(board.writes.length, 1);
  assert.equal(board.tabs.Tasks.cells.length, 3);
  assert.equal(board.tabs.Done.cells.length, 1);
  assert.deepEqual(dispatcher.status().lastPoll.archiveWriteErrors, [
    { id: "P1", code: "BOARD_ARCHIVE_UNCONFIRMED" }, { id: "P2", code: "BOARD_ARCHIVE_UNCONFIRMED" },
  ]);
});

test("archive verifies candidate coordinates together when a protected row moves during verification", async t => {
  const first = ["P1", "Review report", "Claude", "Done"];
  const second = ["P2", "Cancel a review", "Codex", "Canceled"];
  const protectedRow = ["P3", `Review ${["Rent", "Washers", "SA"].join("")}`, "Claude", "Done"];
  const board = realLayoutBoard([first, second, protectedRow], { beforeRowRead(rows, ranges) {
    if (ranges.includes("A3:J3")) [rows[1], rows[3]] = [rows[3], rows[1]];
  } });
  const f = fixture(t, [], board);
  await f.up.dispatcher.tick();
  assert.deepEqual(board.tabs.Tasks.cells.slice(1), [protectedRow, first]);
  assert.deepEqual(board.tabs.Done.cells.slice(1).map(row => row[0]), ["P2"]);
  assert.deepEqual(f.up.dispatcher.status().lastPoll.archiveWriteErrors, [{ id: "P1", code: "BOARD_ROW_UNAVAILABLE" }]);
});

test("archive skips IDs already present in Done and rechecks live mode before a write", async t => {
  const board = realLayoutBoard([
    ["P1", "Review report", "Claude", "Done"], ["P2", "Cancel a review", "Codex", "Canceled"],
  ], { beforeRowRead() { f.profile.dispatcher.mode = "shadow"; } });
  board.tabs.Done.cells.push(["P1", "Earlier report", "Claude", "Done"]);
  const f = fixture(t, [], board);
  await f.up.dispatcher.tick();
  assert.deepEqual(board.writes, []);
  assert.deepEqual(f.up.dispatcher.status().lastPoll.archiveWriteErrors,
    [{ id: "P1", code: "BOARD_ROW_UNAVAILABLE" }, { id: "P2", code: "BOARD_ROW_UNAVAILABLE" }]);
});

function fakeFailureBoard({ beforeRowRead, onWrite } = {}) {
  const rows = [
    ["ID", "Latest note", "Task", "To", "Status", "Order", "Project", "Notes"],
    ["P84", "Owner's original note.", "Review item 84", "Gemini", "Open", "84", "", `Review context.\n${handoffNote}`],
  ];
  const writes = [];
  const boardId = "fixture-board";
  async function callGoogleDrive(tool, args) {
    assert.equal(args.spreadsheet_id, boardId);
    if (tool === "get_spreadsheet_metadata") return { sheets: [{ properties: {
      title: "Tasks", sheetId: 14, gridProperties: { rowCount: rows.length, columnCount: 8 },
    } }] };
    if (tool === "get_spreadsheet_range") {
      const [, start, end] = /^A(\d+):H(\d+)$/.exec(args.range);
      assert.equal(args.sheet_name, "Tasks");
      if (start !== "1") beforeRowRead?.(rows);
      return { values: rows.slice(Number(start) - 1, Number(end)).map(row => [...row]) };
    }
    assert.equal(tool, "batch_update_spreadsheet");
    assert.equal(args.requests.length, 1);
    const { updateCells } = args.requests[0];
    assert.deepEqual(updateCells.range, { sheetId: 14, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 2 });
    assert.equal(updateCells.fields, "userEnteredValue");
    const { stringValue } = updateCells.rows[0].values[0].userEnteredValue;
    writes.push(stringValue);
    const apply = () => { rows[1][1] = stringValue; };
    if (onWrite) await onWrite(apply);
    else apply();
    return {};
  }
  return { rows, writes,
    readBoard: options => readDispatchBoard({ boardId, callGoogleDrive, ...options }),
    writeBoardFailure: options => writeDispatchFailure({ boardId, callGoogleDrive, ...options }),
    writeBoardBadHandoffs: options => writeDispatchBadHandoffs({ boardId, callGoogleDrive, ...options }),
  };
}

test("shadow lists trial, standing, recurring and reference rows in the backlog", async t => {
  const protectedName = ["Rent", "Washers"].join("");
  const tasks = [
    row(1), row(2, { notes: "Hold until approved" }),
    row(3, { notes: "Standing instruction" }), row(4, { flags: "recurring" }),
    row(5, { title: "Reference only" }), row(6, { project: protectedName }),
    row(7, { title: `Review ${protectedName.toLowerCase()}sa` }),
    row(8, { notes: `Discuss ${protectedName.toUpperCase()}` }),
    row(9, { status: "In progress" }), row(10), row(10, { assignee: "Juno" }),
    row(11, { flags: "Trial", assignee: "" }), row(12, { assignee: "Juno" }),
    row(13, { title: "Trial: new workflow", status: "Waiting on Dom" }),
    row(14, { title: "Review free trial billing" }),
    row(15, { status: "Reference" }), row(16, { notes: "Type: Trial" }),
    ...[83, 363, 364, 367].map(id => row(id, { status: "Pinned" })),
  ];
  const f = fixture(t, tasks, { mode: undefined });
  delete f.profile.dispatcher.mode;
  await f.up.dispatcher.tick();
  const state = f.up.dispatcher.status();
  assert.equal(state.mode, "shadow");
  const decisions = Object.fromEntries(state.lastPoll.decisions.map(item => [item.id, item.reason]));
  assert.deepEqual(decisions, {
    P1: "would_dispatch", P2: "held", P6: "excluded_project", P7: "excluded_project", P8: "excluded_project",
    P9: "not_open", P10: "duplicate_id", P12: "would_dispatch", P14: "would_dispatch",
  });
  assert.deepEqual(state.lastPoll.backlog.map(({ id, reason }) => [id, reason]), [
    ["P3", "standing_or_reference"], ["P4", "standing_or_reference"], ["P5", "standing_or_reference"],
    ["P11", "trial"], ["P13", "trial"], ["P15", "standing_or_reference"], ["P16", "trial"],
    ["P83", "standing_or_reference"], ["P363", "standing_or_reference"],
    ["P364", "standing_or_reference"], ["P367", "standing_or_reference"],
  ]);
  assert.deepEqual(state.jobs, []);
  assert.equal(state.starts, 0);
  assert.equal(f.checks.length, 0);
  assert.equal(f.launches.length, 0);
  assert.deepEqual(f.reopen().dispatcher.status().lastPoll, state.lastPoll);
});

for (const [label, overrides, error] of [
  ["missing recipient", { assignee: "" }, "missing_recipient"],
  ["ambiguous recipient", { assignee: "Any agent" }, "invalid_recipient"],
  ["multiple recipients", { assignee: "Codex / Claude" }, "invalid_recipient"],
  ["missing project", { project: "" }, "missing_project"],
  ["unmapped project", { project: "Unknown project" }, "unmapped_project"],
  ["missing spec", { specText: "  " }, "missing_spec"],
  ["missing acceptance criteria", { title: "Review", specText: "", acceptanceCriteria: "" }, ["missing_spec", "missing_acceptance_criteria"]],
  ["placeholder acceptance criteria", { title: "Review", specText: "", acceptanceCriteria: "TBD" }, ["missing_spec", "missing_acceptance_criteria"]],
  ["missing result recipient", { resultRecipient: "" }, "missing_result_recipient"],
]) {
  test(`shadow marks a handoff with ${label} without writing the board`, async t => {
    let writeCalls = 0;
    const writer = () => { writeCalls++; };
    const f = fixture(t, [row(1, overrides)], { mode: "shadow", writeBoardFailure: writer, writeBoardBadHandoffs: writer });
    await f.up.dispatcher.tick();
    const { lastPoll, jobs, starts } = f.up.dispatcher.status();
    const [decision] = lastPoll.decisions;
    assert.equal(decision.reason, "bad_handoff");
    assert.deepEqual(decision.validationErrors, [error].flat());
    assert.deepEqual(lastPoll.failureReports, []);
    assert.deepEqual([jobs.length, starts, f.checks.length, f.launches.length, writeCalls], [0, 0, 0, 0, 0]);
  });
}

test("live marks an unavailable workspace on its first poll and can pick it up once repaired", async t => {
  const task = row(1, { specText: "", specFile: "plan.md", assignee: "Gemini/Antigravity" });
  let writes = 0;
  const f = fixture(t, [task], { writeBoardFailure: () => { writes++; } });
  const { dispatcher } = f.up;
  const badPath = path.join(f.workspace, "missing");
  f.profile.projects[0].path = badPath;
  await dispatcher.tick();
  const [decision] = dispatcher.status().lastPoll.decisions;
  assert.deepEqual(decision, {
    id: "P1", agent: "antigravity", reason: "bad_handoff", validationErrors: ["project_path_unavailable"],
  });
  assert.deepEqual([dispatcher.status().jobs.length, f.checks.length, f.launches.length], [0, 0, 0]);
  fs.writeFileSync(badPath, "Not a directory");
  await dispatcher.tick();
  assert.deepEqual(dispatcher.status().lastPoll.decisions, [decision]);
  f.profile.projects[0].path = f.workspace;
  fs.writeFileSync(path.join(f.workspace, task.specFile), "Review requirements");
  await discoverAndDispatch(dispatcher);
  assert.equal(dispatcher.status().lastPoll.decisions[0].reason, "worker_handoff");
  assert.equal(f.checks[0].cwd, f.workspace);
  assert.equal(writes, 0);
});

test("spec file must be a real file in the mapped workspace even when inline text is present", async t => {
  const tasks = [row(1, { specFile: "missing.md" }), row(2, { specFile: "directory" }),
    row(3, { specFile: "../outside.md" }), row(4, { specFile: "https://example.com/spec.md" }),
    row(5, { specText: "", specFile: "review plan.md" }), row(6, { specText: "" })];
  const f = fixture(t, tasks);
  fs.mkdirSync(path.join(f.workspace, "directory"));
  fs.writeFileSync(path.resolve(f.workspace, tasks[2].specFile), "Outside the project");
  fs.writeFileSync(path.join(f.workspace, tasks[4].specFile), "Project spec");
  tasks[5].specFile = path.join(f.workspace, tasks[4].specFile);
  f.profile.projects[0].repo = "example/review";
  tasks[4].project = f.profile.projects[0].repo;
  tasks[5].project = `${f.workspace}${path.sep}.`;
  await discoverAndDispatch(f.up.dispatcher);
  assert.deepEqual(f.up.dispatcher.status().lastPoll.decisions.map(item => [item.reason, item.validationErrors]), [
    ...Array.from({ length: 4 }, () => ["bad_handoff", ["spec_file_unavailable"]]),
    ["worker_handoff", undefined], ["worker_handoff", undefined],
  ]);
  assert.deepEqual(f.checks.map(check => check.taskId), ["P5", "P6"]);
});

test("a spec removed during preflight is marked bad before a worker can start", async t => {
  const tasks = [row(1, { specFile: "spec.md", specText: "" })];
  const f = fixture(t, tasks, { preflight() {
    fs.unlinkSync(spec);
    return { ok: true, workerPath: "fake-worker" };
  } });
  const spec = path.join(f.workspace, tasks[0].specFile);
  fs.writeFileSync(spec, "Review the release notes");
  await discoverAndDispatch(f.up.dispatcher);
  assert.deepEqual(f.up.dispatcher.status().lastPoll.decisions[0].validationErrors, ["spec_file_unavailable"]);
  assert.deepEqual([f.checks.length, f.launches.length, f.up.dispatcher.status().slotsUsed], [1, 0, 0]);
});

test("live adds one validation note, preserves the row, and dispatches after repair", async t => {
  const board = fakeFailureBoard();
  board.rows[1][7] = handoffNote.replace(`Spec: ${handoff.specText}\n`, "");
  const before = [...board.rows[1]];
  const f = fixture(t, [], board);
  await f.up.dispatcher.tick();
  const { lastPoll, jobs, starts } = f.up.dispatcher.status();
  assert.equal(lastPoll.decisions[0].reason, "bad_handoff");
  assert.deepEqual(lastPoll.validationWriteErrors, []);
  assert.deepEqual([jobs.length, starts, f.checks.length, f.launches.length], [0, 0, 0, 0]);
  const expected = [...before];
  expected[1] += "\n\nAI-first OS bad_handoff: missing_spec";
  assert.deepEqual(board.rows[1], expected);
  await f.reopen().dispatcher.tick();
  assert.deepEqual(board.writes, [expected[1]]);
  board.rows[1][7] = handoffNote;
  await discoverAndDispatch(f.up.dispatcher);
  assert.equal(f.up.dispatcher.status().starts, 1);
});

test("validation writes skip protected, changed, duplicated, and no-longer-live rows", async t => {
  const protectedName = ["Rent", "Washers"].join("");
  for (const change of ["protected", "protected alias", "became protected", "repaired", "duplicate", "shadow", "trial", "reference"]) {
    const board = fakeFailureBoard({ beforeRowRead: rows => {
      if (change === "became protected") rows[1][6] = protectedName;
      if (change === "repaired") rows[1][7] = handoffNote;
      if (change === "shadow") f.profile.dispatcher.mode = "shadow";
    } });
    board.rows[1][7] = "";
    if (change === "protected") board.rows[1][6] = protectedName;
    if (change === "duplicate") board.rows.push([...board.rows[1]]);
    if (change === "trial") board.rows[1][2] = "Trial: Review";
    if (change === "reference") board.rows[1][0] = "P367";
    const f = fixture(t, [], board);
    if (change === "protected alias") {
      board.rows[1][6] = handoff.project;
      f.profile.projects[0].repo = protectedName;
    }
    await f.up.dispatcher.tick();
    assert.deepEqual(board.writes, [], change);
    const { decisions, backlog, validationWriteErrors } = f.up.dispatcher.status().lastPoll;
    if (change === "trial" || change === "reference") assert.equal(backlog.length, 1, change);
    if (["became protected", "repaired", "shadow"].includes(change)) {
      assert.equal(decisions[0].reason, "bad_handoff", change);
      assert.equal(validationWriteErrors[0]?.code, "BOARD_ROW_UNAVAILABLE", change);
    }
  }
});

test("an ambiguous validation write is logged and a recovered mark is deduplicated on readback", async t => {
  const board = fakeFailureBoard({ onWrite(apply) {
    apply();
    throw Object.assign(new Error("Board response did not arrive."), { code: "SHEET_TIMEOUT" });
  } });
  board.rows[1][7] = "";
  const f = fixture(t, [], board);
  await f.up.dispatcher.tick();
  assert.deepEqual(f.up.dispatcher.status().lastPoll.validationWriteErrors, [{ id: "P84", code: "SHEET_TIMEOUT" }]);
  const { dispatcher } = f.reopen();
  await dispatcher.tick();
  assert.deepEqual(dispatcher.status().lastPoll.validationWriteErrors, []);
  assert.equal(board.writes.length, 1);
});

test("local dispatch and Juno acceptance recheck validation after discovery", async t => {
  const tasks = [row(1), row(2, { assignee: "Juno" })];
  const marks = [];
  const f = fixture(t, tasks, {
    preflight() {
      tasks[0].specText = "";
      return { ok: true, workerPath: "fake-worker" };
    },
    writeBoardBadHandoffs({ reports }) {
      marks.push(reports.map(({ task }) => task.id));
      return [];
    },
  });
  const { dispatcher } = f.up;
  await dispatcher.tick();
  assert.deepEqual(dispatcher.junoWork().queued, ["P2"]);
  tasks[1].resultRecipient = "";
  await assert.rejects(dispatcher.acceptJuno("P2", randomUUID()), { code: "DISPATCH_CONFLICT" });
  assert.deepEqual(dispatcher.status().lastPoll.decisions.find(item => item.id === "P2").validationErrors, ["missing_result_recipient"]);
  assert.deepEqual(dispatcher.junoWork().queued, []);
  assert.deepEqual(marks, [["P2"]]);
  await dispatcher.tick();
  assert.deepEqual(dispatcher.status().lastPoll.decisions.map(item => item.validationErrors), [
    ["missing_spec"], ["missing_result_recipient"],
  ]);
  assert.deepEqual(dispatcher.junoWork().queued, []);
  assert.equal(dispatcher.status().starts, 0);
  assert.equal(f.launches.length, 0);
});

test("shadow uses a full paged fallback when a canonical Tasks header has additional dispatch columns", async t => {
  const boardId = "fixture-board";
  const metadata = { sheets: [{ properties: { title: "Tasks", gridProperties: { rowCount: 501, columnCount: 12 } } }] };
  const first = [
    ["ID", "Task", "To", "Status", "Latest note", "Order", "From", "Updated", "Created", "Spec file", "Dispatch", "Project"],
    ["P1", "Review the release", "Gemini", "Open", "", "1", "", "", "", "", "manual"],
    ["P2", "Review a draft", "Gemini", "Open", "", "2", "", "", "", "", "", ["Rent", "Washers"].join("")],
  ];
  const last = [["P3", "Review docs", "Gemini", "Open", handoffNote]];
  let directMetadataReads = 0;
  const directSheets = { forBoard: () => ({
    async getMetadata() { directMetadataReads++; return metadata; },
    async readRange(_tab, range) { return (range.startsWith("A501:") ? last : first).map(row => row.slice(0, 10)); },
  }) };
  const ranges = [];
  const callGoogleDrive = async (tool, args) => {
    if (tool === "get_spreadsheet_metadata") return metadata;
    assert.equal(tool, "get_spreadsheet_range");
    ranges.push(args.range);
    return { values: args.range === "A1:L500" ? first : last };
  };
  const f = fixture(t, [], { mode: "shadow", readBoard: () => readDispatchBoard({ boardId, directSheets, callGoogleDrive }) });
  const { dispatcher } = f.up;
  await Promise.all([dispatcher.tick(), dispatcher.tick()]);
  assert.deepEqual(dispatcher.status().lastPoll.decisions.map(item => item.reason), ["held", "excluded_project", "would_dispatch"]);
  assert.equal(directMetadataReads, 1);
  assert.deepEqual(ranges, ["A1:L500", "A501:L501"]);
  assert.deepEqual([f.checks.length, f.launches.length, dispatcher.status().jobs.length], [0, 0, 0]);
});

test("coalesced ticks read one Tasks snapshot for discovery and each live dispatch cycle", async t => {
  const board = [
    ["ID", "Task", "To", "Status", "Latest note", "Order", "From", "Updated", "Created", "Spec file"],
    ["P1", "Check release", "Gemini", "Open", handoffNote, "1"],
    ["P2", "Review docs", "Gemini", "Open", handoffNote, "2"],
    ["P3", "Review intake", "Gemini", "Open", handoffNote, "3"],
  ];
  let snapshots = 0;
  let pages = 0;
  const directSheets = { forBoard(boardId) {
    assert.equal(boardId, "fixture-board");
    return {
      async getMetadata() {
        snapshots++;
        return { sheets: [{ properties: { title: "Tasks", gridProperties: { rowCount: 4, columnCount: 10 } } }] };
      },
      async readRange(tab, range) {
        assert.equal(tab, "Tasks");
        assert.equal(range, "A1:J4");
        pages++;
        return board;
      },
    };
  } };
  const f = fixture(t, [], {
    readBoard: () => readDispatchBoard({ boardId: "fixture-board", directSheets, callGoogleDrive: () => assert.fail("Unexpected MCP call") }),
    preflight({ taskId }) {
      if (taskId === "P2") board[2][4] = "Hold pending approval";
      return { ok: true, workerPath: "fake-worker" };
    },
  });
  const { dispatcher } = f.up;
  await Promise.all([dispatcher.tick(), dispatcher.tick()]);
  assert.deepEqual([snapshots, pages, f.launches.length], [1, 1, 0]);
  await Promise.all([dispatcher.tick(), dispatcher.tick()]);
  assert.deepEqual([snapshots, pages, f.launches.length], [2, 2, 2]);
  assert.deepEqual(dispatcher.status().lastPoll.decisions.map(item => item.reason), ["worker_handoff", "held", "worker_handoff"]);
});

test("preflight must pass before one of six Chicago-day starts is consumed", async t => {
  const f = fixture(t, Array.from({ length: 9 }, (_, i) => row(i + 1)), {
    preflight: ({ taskId }) => taskId === "P1" ? { ok: false, code: "AUTH_REQUIRED" } : { ok: true, workerPath: "fake" },
  });
  await discoverAndDispatch(f.up.dispatcher);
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
  await discoverAndDispatch(f.up.dispatcher);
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
  await dispatcher.tick();
  available = true;
  tasks[2].notes = "Do not start";
  await dispatcher.tick();
  assert.equal(f.launches.length, 1);
  assert.deepEqual(dispatcher.junoWork().queued, ["P31"]);
  assert.equal((await dispatcher.acceptJuno("P31", randomUUID())).startedAt, f.now());
});

test("crash recovery retries both unstarted states and preserves live and finished work", async t => {
  const f = fixture(t, [row(40), row(41), row(42), row(43), row(44)], {
    isAlive: pid => pid === 456,
    launch({ queue, runId }) {
      const job = queue.findRun(runId);
      if (job.task_id !== "P40") {
        assert.ok(queue.beginLocal(runId, job.task_id === "P43" ? 456 : 123));
        if (job.task_id !== "P44") queue.recordStart(runId);
      }
      if (job.task_id === "P42") queue.finish(runId, { ok: true, text: "Persisted" });
    },
  });
  await discoverAndDispatch(f.up.dispatcher);
  assert.equal(f.launches.length, 5);
  const originalRun = f.up.dispatcher.status().jobs.find(job => job.task_id === "P40").run_id;
  const unstartedRun = f.up.dispatcher.status().jobs.find(job => job.task_id === "P44").run_id;
  f.jump(10 * 60 * 1000);
  const { dispatcher, queue } = f.reopen();
  await discoverAndDispatch(dispatcher);
  assert.equal(f.launches.length, 7);
  const byId = Object.fromEntries(dispatcher.status().jobs.map(job => [job.task_id, job]));
  assert.notEqual(byId.P40.run_id, originalRun);
  assert.equal(queue.beginLocal(originalRun, 123), null);
  assert.equal(byId.P41.state, "interrupted");
  assert.notEqual(byId.P41.started_at, null);
  assert.equal(byId.P41.finished_at, f.now());
  assert.equal(JSON.parse(byId.P41.result_json).failure, "worker_interrupted");
  assert.match(byId.P41.reason, /exited without a completion receipt/);
  assert.equal(byId.P42.state, "finished");
  assert.equal(byId.P42.result_json, '{"ok":true,"text":"Persisted"}');
  assert.equal(byId.P43.state, "running");
  assert.equal(queue.finish(byId.P43.run_id, { ok: true }).state, "finished");
  assert.notEqual(byId.P44.run_id, unstartedRun);
  assert.equal(queue.recordStart(unstartedRun), false);
  assert.equal(dispatcher.status().starts, 3);
});

test("leases renew durably and reclaim only expired claims with a confirmed stopped worker", t => {
  const f = fixture(t, []);
  let { queue } = f.up;
  const task = row(80);
  queue.enqueue("fixture-board", task.id, "antigravity");
  queue.authorize("fixture-board", task.id, "antigravity", "lease", { task });
  queue.beginLocal("lease", 123);
  const first = queue.getClaim("lease");
  assert.equal(first.owner, "antigravity");
  assert.ok(first.machine);
  assert.equal(first.run_id, "lease");
  assert.equal(first.heartbeat_at, f.now());
  f.jump(30_000);
  assert.equal(queue.heartbeat("lease"), true);
  ({ queue } = f.reopen());
  const renewed = queue.getClaim("lease");
  assert.ok(renewed.lease_expires_at > first.lease_expires_at);
  queue.recover(() => false);
  assert.equal(queue.findRun("lease").state, "launching");
  f.jump(renewed.lease_expires_at - f.now());
  queue.recover(() => true);
  queue.recover(() => undefined);
  assert.equal(queue.findRun("lease").state, "launching");
  assert.equal(queue.authorize("fixture-board", task.id, "antigravity", "too-early", { task }), null);
  queue.recover(() => false);
  assert.equal(queue.findRun("lease").state, "retry_pending");
  assert.equal(queue.getClaim("lease").stopped_at, f.now());
  assert.equal(queue.heartbeat("lease"), false);
  assert.ok(queue.authorize("fixture-board", task.id, "antigravity", "reclaimed", { task }));
});

test("an expired claim with a live harness cannot be reclaimed after its supervisor exits", t => {
  const f = fixture(t, []);
  const { queue } = f.up;
  const task = row(81);
  queue.enqueue("fixture-board", task.id, "antigravity");
  queue.authorize("fixture-board", task.id, "antigravity", "orphan", { task });
  queue.beginLocal("orphan", 123);
  queue.recordStart("orphan", 456);
  const { machine, lease_expires_at } = queue.getClaim("orphan");
  f.jump(lease_expires_at - f.now());
  queue.recover(() => false, { machine: "other-machine" });
  queue.recover(pid => pid === 456, { machine });
  assert.equal(queue.findRun("orphan").state, "running");
  queue.recover(() => false, { machine });
  assert.equal(queue.findRun("orphan").state, "retry_pending");
});

test("registered worker exits before handoff exhaust the same retry budget", async t => {
  const f = fixture(t, [row(82)], { launch: () => 123 });
  const { dispatcher } = f.up;
  await discoverAndDispatch(dispatcher);
  for (let i = 0; i < 3; i++) {
    f.jump(120_000);
    await dispatcher.tick();
  }
  assert.equal(f.launches.length, 3);
  assert.equal(dispatcher.status().jobs[0].state, "failed");
  assert.equal(dispatcher.status().jobs[0].reason, "The worker exited before accepting the task prompt.");
  assert.equal(dispatcher.status().starts, 0);
});

test("classified failures resume a saved checkpoint across restart and count each start", async t => {
  const prompts = [];
  const board = fakeFailureBoard();
  const failureReason = "HTTP 503 from upstream.\nThe standing service returned an error.";
  const f = fixture(t, [], {
    ...board,
    launch: ({ queue, runId }) => runLocalDispatch({
      queue, runId, runner: async ({ onSpawn, prompt }) => {
        onSpawn(456);
        prompts.push(prompt);
        return {
          ok: false, exitCode: 1, stdout: "Completed the document inventory.",
          failure: { kind: "transient", reason: failureReason },
        };
      },
    }),
  });
  await discoverAndDispatch(f.up.dispatcher);
  const first = f.up.dispatcher.status().jobs[0];
  assert.equal(first.state, "retry_pending");
  assert.equal(f.up.queue.getClaim(first.run_id).stopped_at, f.now());
  const { dispatcher } = f.reopen();
  await discoverAndDispatch(dispatcher);
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(prompts.length, 3);
  assert.ok(prompts[0].includes(`Spec text:\n${handoff.specText}`));
  assert.ok(prompts[0].includes(`Acceptance criteria:\n${handoff.acceptanceCriteria}`));
  assert.ok(prompts[0].includes(`Result recipient: ${handoff.resultRecipient}`));
  assert.match(prompts[1], /Resume.*checkpoint/i);
  assert.ok(prompts[1].includes(failureReason));
  assert.match(prompts[1], /Completed the document inventory\./);
  assert.equal(dispatcher.status().starts, 3);
  const failed = dispatcher.status().jobs[0];
  assert.equal(failed.state, "failed");
  assert.equal(failed.reason, failureReason);
  assert.equal(dispatcher.status().lastPoll.decisions[0].failureReason, failed.reason);
  assert.equal(board.writes.length, 3);
  assert.ok(board.rows[1][1].startsWith("Owner's original note.\n\n"));
  assert.equal(board.rows[1][1].split(failureReason).length, 4);
  assert.equal(board.rows[1][4], "Open");
  assert.equal(board.rows[1][7], `Review context.\n${handoffNote}`);
});

test("pending failures survive a switch to shadow and a newly excluded row is never written", async t => {
  const name = ["Rent", "Washers"].join("");
  const board = fakeFailureBoard({ beforeRowRead: rows => { rows[1][6] = name; } });
  const f = fixture(t, [], { ...board, launch() { throw new Error("Worker process could not start."); } });
  await discoverAndDispatch(f.up.dispatcher);
  f.profile.dispatcher.mode = "shadow";
  const { dispatcher, queue } = f.reopen();
  await dispatcher.tick();
  assert.equal(queue.listFailures("fixture-board")[0].write_started_at, null);
  assert.equal(board.rows[1][6], "", "Shadow must not reach the writer's fresh row read");
  f.profile.dispatcher.mode = "live";
  await dispatcher.tick();
  assert.equal(board.rows[1][6], name);
  assert.deepEqual(board.writes, []);
  assert.equal(dispatcher.status().lastPoll.failureReports[0].code, "BOARD_ROW_UNAVAILABLE");
  assert.equal(queue.listFailures("fixture-board")[0].write_started_at, null);
});

test("an ambiguous board write is only acknowledged by readback and is never blindly repeated", async t => {
  for (const committed of [false, true]) {
    const board = fakeFailureBoard({ onWrite(apply) {
      if (committed) apply();
      throw Object.assign(new Error("Board response did not arrive."), { code: "SHEET_TIMEOUT" });
    } });
    const f = fixture(t, [], { ...board, launch: ({ queue, runId }) => runLocalDispatch({
      queue, runId, runner: async ({ onSpawn }) => {
        onSpawn(456);
        return { ok: false, failure: { kind: "error", reason: "Review failed at the final check." } };
      },
    }) });
    await discoverAndDispatch(f.up.dispatcher);
    await f.up.dispatcher.tick();
    assert.equal(f.up.dispatcher.status().lastPoll.failureReports[0].code, "SHEET_TIMEOUT");
    const { dispatcher, queue } = f.reopen();
    await dispatcher.tick();
    assert.equal(board.writes.length, 1);
    assert.equal(queue.listFailures("fixture-board")[0].reported_at !== null, committed);
    assert.equal(dispatcher.status().lastPoll.failureReports[0]?.code, committed ? undefined : "BOARD_WRITE_UNCONFIRMED");
  }
});

test("a crashed claim with a recorded external action is held after both processes exit", async t => {
  const f = fixture(t, [row(87)], {
    launch({ queue, runId }) {
      queue.beginLocal(runId, 123);
      queue.recordStart(runId, 456);
      queue.recordExternalAction(runId);
    },
  });
  await discoverAndDispatch(f.up.dispatcher);
  f.jump(3 * 60_000);
  const { dispatcher } = f.reopen();
  await discoverAndDispatch(dispatcher);
  assert.equal(f.launches.length, 1);
  const [job] = dispatcher.status().jobs;
  assert.equal(job.state, "failed");
  assert.match(job.reason, /External action outcome is unconfirmed.*worker and its harness exited/);
});

test("an unconfirmed worker exit holds action requests from dedicated handoff fields", async t => {
  for (const field of ["specText", "acceptanceCriteria"]) {
    const f = fixture(t, [row(1, { [field]: "Deploy the approved release" })], {
      launch({ queue, runId }) {
        queue.beginLocal(runId, 123);
        queue.recordStart(runId, 456);
        const checkpoint = JSON.parse(queue.getClaim(runId).checkpoint_json);
        assert.equal(checkpoint.externalActionPossible, true);
        if (field === "acceptanceCriteria") {
          // Simulate a checkpoint saved before this field was checked.
          checkpoint.externalActionPossible = false;
          f.up.store.db.prepare("UPDATE board_dispatch_claims SET checkpoint_json = ? WHERE run_id = ?")
            .run(JSON.stringify(checkpoint), runId);
        }
      },
    });
    await discoverAndDispatch(f.up.dispatcher);
    f.jump(3 * 60_000);
    await discoverAndDispatch(f.reopen().dispatcher);
    assert.equal(f.launches.length, 1);
    assert.match(f.up.dispatcher.status().jobs[0].reason, /External action outcome is unconfirmed/);
  }
});

test("a lost release outcome is held and preserves the exact worker failure", async t => {
  const f = fixture(t, [row(85, { title: "Deploy the approved release" })], {
    launch: ({ queue, runId }) => runLocalDispatch({
      queue, runId, runner: async ({ onSpawn }) => {
        onSpawn(456);
        throw Object.assign(new Error("No confirmation arrived from the release service."), { code: "ETIMEDOUT" });
      },
    }),
  });
  const { dispatcher } = f.up;
  await discoverAndDispatch(dispatcher);
  await dispatcher.tick();
  assert.equal(f.launches.length, 1);
  const job = dispatcher.status().jobs[0];
  assert.equal(job.state, "failed");
  assert.equal(JSON.parse(job.result_json).failure, "external_action_unconfirmed");
  assert.match(job.reason, /External action outcome is unconfirmed.*No confirmation arrived from the release service\./);
  assert.equal(dispatcher.status().lastPoll.decisions[0].failureReason, job.reason);
});

test("run-time auth failures open the circuit and are never retried", async t => {
  const f = fixture(t, [row(86)], {
    launch: ({ queue, runId }) => runLocalDispatch({
      queue, runId, preflight: require("../../lib/v2/preflight.cjs").createPreflight({ store: f.up.store }),
      runner: async ({ onSpawn }) => {
        onSpawn(456);
        return { ok: false, exitCode: 1, failure: { kind: "auth_expired", reason: "OAuth session revoked." } };
      },
    }),
  });
  await discoverAndDispatch(f.up.dispatcher);
  await f.up.dispatcher.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.up.store.getQuota("antigravity").status, "auth_expired");
  assert.equal(f.up.dispatcher.status().jobs[0].reason, "OAuth session revoked.");
});

test("a recovered launch cannot deliver its prompt without owning the start receipt", async t => {
  const f = fixture(t, [row(39)], {
    async launch({ queue, runId }) {
      let delivered = false;
      await runLocalDispatch({ queue, runId, pid: 123, runner: async ({ onSpawn }) => {
        f.jump(3 * 60_000);
        queue.recover(() => false);
        onSpawn();
        delivered = true;
        return { ok: true, exitCode: 0, stdout: "Unexpected delivery" };
      } });
      assert.equal(delivered, false);
    },
  });
  await discoverAndDispatch(f.up.dispatcher);
  assert.equal(f.up.dispatcher.status().lastPoll.decisions[0].reason, "worker_handoff");
  assert.equal(f.up.dispatcher.status().jobs[0].state, "retry_pending");
  assert.equal(f.up.dispatcher.status().starts, 0);
});

test("a pause between worker creation and spawn leaves the assignment queued without spending a start", async t => {
  const f = fixture(t, [row(63)], {
    async launch({ queue, runId }) {
      let blocked = false;
      let delivered = false;
      await runLocalDispatch({
        queue, runId, pid: 123, isBlocked: () => blocked,
        runner: async ({ onSpawn }) => {
          blocked = true;
          onSpawn();
          delivered = true;
        },
      });
      assert.equal(delivered, false);
    },
  });
  await discoverAndDispatch(f.up.dispatcher);
  const state = f.up.dispatcher.status();
  assert.equal(state.jobs[0].state, "queued");
  assert.equal(state.jobs[0].reason, "worker_blocked");
  assert.equal(state.starts, 0);
});

test("a restriction added during local preflight prevents the automatic start", async t => {
  const tasks = [row(45)];
  const f = fixture(t, tasks, {
    preflight() {
      tasks[0] = { ...tasks[0], notes: "Do not auto-wake" };
      return { ok: true, workerPath: "fake" };
    },
  });
  await discoverAndDispatch(f.up.dispatcher);
  assert.equal(f.up.dispatcher.status().starts, 0);
  assert.equal(f.up.dispatcher.status().jobs[0].reason, "held");
  assert.deepEqual(f.launches, []);
});

test("changing the configured worker during preflight invalidates the old authorization", async t => {
  const f = fixture(t, [row(57)], {
    preflight() {
      f.profile.dispatcher.models.antigravity.modelId = "replacement-model";
      return { ok: true, workerPath: "fake" };
    },
  });
  await discoverAndDispatch(f.up.dispatcher);
  assert.equal(f.up.dispatcher.status().starts, 0);
  assert.deepEqual(f.launches, []);
});

test("Juno can recover a previously accepted receipt while new starts are paused", async t => {
  const f = fixture(t, [row(58, { assignee: "Juno" }), row(59, { assignee: "Juno" })]);
  const { dispatcher, store } = f.up;
  await dispatcher.tick();
  const requestId = randomUUID();
  const receipt = await dispatcher.acceptJuno("P58", requestId);
  store.setQueuePaused(true);
  assert.deepEqual(await dispatcher.acceptJuno("P58", requestId), receipt);
  assert.deepEqual(dispatcher.junoWork(), { queued: [], running: [receipt] });
  await assert.rejects(dispatcher.acceptJuno("P59", randomUUID()), { code: "DISPATCH_CONFLICT" });
  assert.equal(dispatcher.finishJuno(requestId, "Finished while paused.").result, "Finished while paused.");
  assert.equal(dispatcher.status().starts, 1);
});

test("starting the daemon in default shadow never invokes a board writer or worker preflight", async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-dispatch-shadow-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const open = ["P1", "Project: Example project. Spec: Review the report.", "Gemini", "Open", "", 1, "Owner"];
  const completed = ["P2", "Completed review", "Claude", "Completed"];
  const canceled = ["P3", "Superseded review", "Codex", "Canceled"];
  const invalid = ["P4", "Incomplete handoff", "Gemini", "Open"];
  const board = realLayoutBoard([open, completed, canceled, invalid]);
  saveProfile({
    connectors: { sheetsSync: { boardId: board.boardId, enabled: true } },
    dispatcher: { models: { antigravity: { modelId: "example-model" } } },
    projects: [{ name: handoff.project, path: profileDir }],
  }, { profileDir });
  const calls = [];
  let polls = 0;
  let preflights = 0;
  const daemon = createDaemon({
    profileDir, dispatcherPollMs: 10,
    vault: { get: () => "fixture-phone-token", set: () => assert.fail("Unexpected secret write") },
    listModelsFn: async () => [],
    preflight: { check() { preflights++; return { ok: true, workerPath: "fixture" }; } },
    callGoogleDrive(tool, args) {
      calls.push({ tool, args });
      if (tool === "get_spreadsheet_range" && args.sheet_name === "Tasks") polls++;
      return board.callGoogleDrive(tool, args);
    },
  });
  try {
    await daemon.start({ port: 0 });
    for (let i = 0; i < 50 && polls < 3; i++) await wait(10);
    await daemon.dispatcher.tick();
    assert.ok(polls >= 3, "The daemon should exercise its automatic poller");
    assert.deepEqual(await daemon.sheetSync.syncOnce(), { synced: false, reason: "BOARD_READ_ONLY" });
    const { mode, lastPoll, jobs, starts } = daemon.dispatcher.status();
    assert.equal(mode, "shadow");
    assert.deepEqual(lastPoll.decisions.map(({ reason }) => reason), ["would_dispatch", "not_open", "not_open", "bad_handoff"]);
    assert.deepEqual([jobs.length, starts, preflights, board.writes.length], [0, 0, 0, 0]);
    assert.equal(calls.some(({ tool, args }) => tool === "batch_update_spreadsheet" || args.sheet_name === "Done"), false);
    assert.deepEqual(board.tabs.Tasks.cells.slice(1), [open, completed, canceled, invalid]);
    assert.equal(board.tabs.Done.cells.length, 1);
  } finally {
    await daemon.stop();
  }
});

test("daemon polls without a wake and only the Muse connector can accept and finish a Juno row", async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "aios-dispatch-daemon-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  saveProfile({
    connectors: { muse: { enabled: true }, sheetsSync: { boardId: "fixture-board" } },
    dispatcher: { mode: "live", junoEnabled: true },
    projects: [{ name: handoff.project, path: profileDir }],
  }, { profileDir });
  const board = [
    ["ID", "Latest note", "Status", "Task", "To", "Order", "Project", "Notes", "Held", "Type", "Dispatch"],
    ["P46", handoffNote, "Open", "Check quality", "Juno", "1"],
    ["P47", "", "Open", "Review releases", "Juno", "2", "", "", "TRUE"],
    ["P48", "", "Open", "Review policies", "Juno", "3", "", "", "", "Reference"],
    ["P49", "", "Open", "Review reports", "Juno", "4", "", ["rent", "washerssa"].join("")],
    ["P60", "", "Open", "Do not dispatch until reviewed", "Juno", "5"],
    ["P61", "", "Open", "Review budgets", "Juno", "6", "", "", "", "", false],
    ["P62", "", "Open", "Review summaries", "Juno", "7", "", "", "", ["Rent", "Washers"].join("")],
    ["P63", "Owner note", "Open", "Incomplete review", "Juno", "8"],
  ];
  let reads = 0;
  let validationWrites = 0;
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
        title: "Tasks", sheetId: 14, gridProperties: { rowCount: board.length, columnCount: board[0].length },
      } }] };
      if (tool === "batch_update_spreadsheet") {
        assert.equal(args.requests.length, 1);
        const { updateCells } = args.requests[0];
        assert.deepEqual(updateCells.range, { sheetId: 14, startRowIndex: 8, endRowIndex: 9, startColumnIndex: 1, endColumnIndex: 2 });
        board[8][1] = updateCells.rows[0].values[0].userEnteredValue.stringValue;
        validationWrites++;
        return {};
      }
      assert.equal(tool, "get_spreadsheet_range");
      if (args.range === "A1:J9") return { values: board.map(row => row.slice(0, 10)) };
      if (args.range === "A9:K9") return { values: [[...board[8]]] };
      assert.equal(args.range, "A1:K9");
      reads++;
      return { values: board.map(row => [...row]) };
    },
    preflight: { check: () => assert.fail("Juno accepts directly without running a local CLI") },
  });
  const { url } = await daemon.start({ port: 0 });
  try {
    for (let i = 0; i < 50 && (reads < 3 || validationWrites === 0); i++) await wait(20);
    assert.ok(reads >= 3, "The polling timer should run repeatedly without a wake");
    assert.equal(validationWrites, 1);
    assert.match(board[8][1], /^Owner note\n\nAI-first OS bad_handoff: missing_project, missing_spec/);
    assert.equal(board[8][2], "Open");
    const route = `${url}/api/v2/intake/dispatcher/juno`;
    const post = async (action, body, token = museToken) => fetch(`${route}/${action}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal((await post("queue", {}, "fixture-phone-token")).status, 403);
    assert.deepEqual(await (await post("queue", {})).json(), { queued: ["P46"], running: [] });
    assert.deepEqual(daemon.dispatcher.status().jobs.map(job => job.task_id), ["P46"]);
    const requestId = randomUUID();
    assert.equal((await post("start", { taskId: "P49", requestId })).status, 409);
    const receipt = await (await post("start", { taskId: "P46", requestId })).json();
    assert.equal(receipt.task.id, "P46");
    assert.equal(receipt.task.specText, handoff.specText);
    assert.equal(receipt.task.acceptanceCriteria, handoff.acceptanceCriteria);
    assert.equal(receipt.task.resultRecipient, handoff.resultRecipient);
    assert.ok(receipt.startedAt);
    const result = "Review finished. " + "\u0001".repeat(65000);
    const finish = await (await post("finish", { requestId, result })).json();
    assert.ok(finish.finishedAt >= receipt.startedAt);
    assert.equal(finish.result, result);
  } finally {
    await daemon.stop();
  }
});

test("Juno and local workers share the same cap, and racing Juno accepts produce one receipt", async t => {
  const f = fixture(t, [
    ...Array.from({ length: 5 }, (_, i) => row(i + 50)),
    row(55, { assignee: "Juno" }), row(56, { assignee: "Juno" }),
  ]);
  await discoverAndDispatch(f.up.dispatcher);
  const attempts = await Promise.allSettled([
    f.up.dispatcher.acceptJuno("P55", randomUUID()),
    f.up.dispatcher.acceptJuno("P56", randomUUID()),
  ]);
  assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
  assert.equal(attempts.find(attempt => attempt.status === "rejected").reason.code, "DISPATCH_CONFLICT");
  assert.equal(f.up.dispatcher.status().starts, 6);
  assert.equal(f.up.dispatcher.junoWork().queued.length, 1);
});

test("a local launch crossing Chicago midnight still occupies a slot on the new day", async t => {
  const tasks = [row(70), ...Array.from({ length: 6 }, (_, i) => row(i + 71, { assignee: "Juno" }))];
  const f = fixture(t, tasks, { launch: () => {} });
  const { dispatcher } = f.up;
  const workerStore = createStore({ dbPath: f.dbPath, now: f.now });
  try {
    const workerQueue = createDispatchQueue(workerStore.db, f.now);
    f.jump((24 * 60 + 54) * 60 * 1000);
    await discoverAndDispatch(dispatcher);
    const [runId] = f.launches;
    const original = workerQueue.beginLocal(runId, 123);
    assert.equal(original.start_day, chicagoDay(f.now()));
    f.jump(60 * 1000);
    assert.notEqual(original.start_day, chicagoDay(f.now()));
    for (const task of tasks.slice(1, 6)) await dispatcher.acceptJuno(task.id, randomUUID());
    await assert.rejects(dispatcher.acceptJuno("P76", randomUUID()), { code: "DISPATCH_CONFLICT" });
    assert.equal(dispatcher.status().starts, 5);
    assert.equal(workerQueue.recordStart(runId), true);
    assert.equal(workerQueue.findRun(runId).start_day, chicagoDay(f.now()));
    assert.equal(dispatcher.status().starts, 6);
    assert.equal(dispatcher.status().slotsUsed, 6);
  } finally {
    workerStore.close();
  }
});
