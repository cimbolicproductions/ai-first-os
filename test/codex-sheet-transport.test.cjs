"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createCodexSheetTransport } = require("../lib/codex-sheet-transport.cjs");

test("the connected Sheets transport appends literal values to the requested tab", async () => {
  const calls = [];
  const transport = createCodexSheetTransport({ boardId: "board-fixture" }, async (tool, args) => {
    calls.push([tool, args]);
    if (tool === "get_spreadsheet_range") return { range: "Tasks!A1:A1", majorDimension: "ROWS", values: [["ID"]] };
    return { replies: [{}] };
  });
  assert.deepEqual(await transport.readRange("Tasks", "A1:A1"), [["ID"]]);
  await transport.appendRows(4, [["P1", "=1+1"]]);
  assert.ok(calls.every(([, args]) => args.spreadsheet_id === "board-fixture"));
  const { appendCells } = calls[1][1].requests[0];
  assert.equal(appendCells.sheetId, 4);
  assert.equal(appendCells.rows[0].values[1].userEnteredValue.stringValue, "=1+1");
});


test("the connector's empty range is valid only with a range envelope", async () => {
  const empty = createCodexSheetTransport({ boardId: "fixture" }, async () => ({ range: "Tasks!A2:J3", majorDimension: "ROWS", values: null }));
  assert.deepEqual(await empty.readRange("Tasks", "A2:J3"), []);
  const malformed = createCodexSheetTransport({ boardId: "fixture" }, async () => ({ values: null }));
  await assert.rejects(malformed.readRange("Tasks", "A2:J3"), { code: "SHEET_RESPONSE" });
});
