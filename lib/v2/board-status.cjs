"use strict";

const { isDeepStrictEqual } = require("node:util");
const { createCodexSheetTransport } = require("../codex-sheet-transport.cjs");
const { DIRECT_UNAVAILABLE } = require("../google-sheets-transport.cjs");
const { resolveProject } = require("./profile.cjs");

const TAB = "Tasks";
const DONE_TAB = "Done";
const HEADERS = ["id", "task", "to", "status", "order"];
const TASK_COLUMNS = ["id", "task", "to", "status", "latest note", "order", "from", "updated", "created", "spec file"];
const COMPLETION_COLUMNS = ["what was asked", "what was completed", "done by", "completed"];
const DONE_COLUMNS = [...TASK_COLUMNS, ...COMPLETION_COLUMNS];
const centralTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", timeZoneName: "short", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true,
});
const ROWS_PER_PAGE = 500;
const MAX_ROWS = 2000;
const MAX_COLUMNS = 26;
const MAX_WAITING_RESULTS = 25;
const BAD_HANDOFF_PREFIX = "AI-first OS bad_handoff: ";
const EXCLUDED_PROJECT = /rent[\s_\p{Pd}]*washers/iu;
const terminalBoardStatus = status => /^(?:done|completed|cancell?ed)$/i.test(status);
const BOARD = "(?:agent tasks(?: (?:sheet|board))?|(?:the |my |our )?(?:task )?board)";
const DIRECT_QUESTION = new RegExp([
  `^(?:what's|what is|what are) (?:next|open|pending|at hand|waiting|in progress|on|(?:the |my )?tasks) (?:on |in |from )?(?:the )?${BOARD}$`,
  `^(?:show|list|read|check) (?:me )?(?:(?:the |my )?(?:next|open|pending|current) tasks (?:on |in |from ))?(?:the )?${BOARD}$`,
  `^(?:what's|what is) (?:the )?status (?:of|on) (?:the )?${BOARD}$`,
  `^what tasks are at hand(?: (?:on|in) ${BOARD})?$`,
].join("|"));
const BOARD_CLARIFICATION = /^(?:i )?(?:i (?:mean|meant) (?:the )?)?agent tasks(?: (?:sheet|board))?(?: is what i (?:was asking about|meant))?$/;
const GENERAL_QUESTION = /^(?:what's|what is|what are) (?:next|open|pending|at hand|waiting|in progress|(?:the |my )?open tasks)$/;
const WAITING_QUESTION = "(?:which(?: (?:ones|tasks))?(?: are)?|what(?:'s| is|(?: tasks)? are)|(?:show|list)(?: me)?(?: (?:the )?tasks)?) waiting (?:on|for) (?:me|dom)";
const DIRECT_WAITING_QUESTION = new RegExp(`^${WAITING_QUESTION} (?:on|in|from) (?:the )?${BOARD}$`);
const WAITING_FOLLOWUP = new RegExp(`^(?:and )?${WAITING_QUESTION}$`);

const TASK_LOOKUP = /^(?:and |(?:can|could|would) you )?(?:(?:what is|what's|what about|tell me about|show(?: me)?|look up|find|i (?:asked|meant to ask) about) (?:(?:the )?(?:status of|latest on) )?(?:task )?)?(p\d+)(?: on agent tasks)?$/;

function normalizeQuestion(content) {
  return String(content || "").toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim()
    .replace(/[?!.]+$/, "").replace(/^please | please$/g, "");
}

function boardQuestionIntent(thread) {
  let previous = "";
  let intent = null;
  for (const message of thread || []) {
    if (message.role !== "owner" && message.role !== "user") continue;
    const question = normalizeQuestion(message.content);
    if (DIRECT_WAITING_QUESTION.test(question) || (intent && WAITING_FOLLOWUP.test(question))) {
      intent = "waiting_on_owner";
    } else if (DIRECT_QUESTION.test(question)
      || (BOARD_CLARIFICATION.test(question) && (intent || GENERAL_QUESTION.test(previous)))) {
      intent = "overview";
    } else {
      intent = null;
    }
    previous = question;
  }
  return intent;
}

function boardTaskLookupId(content) {
  return TASK_LOOKUP.exec(normalizeQuestion(content))?.[1].toUpperCase() ?? null;
}

function cleanCell(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function taskSummary(task) {
  const description = task.title.length <= 145 ? task.title : `${task.title.slice(0, 142)}…`;
  const order = Number.isFinite(task.order) ? `, order ${task.order}` : "";
  return `${task.id} · ${task.assignee} · ${description} (${task.status}${order})`;
}

function openBoard(boardId, callGoogleDrive) {
  if (!boardId) {
    throw Object.assign(new Error("Agent Tasks isn’t connected here."), { code: "BOARD_NOT_CONFIGURED" });
  }
  return createCodexSheetTransport({ boardId }, callGoogleDrive);
}

async function readWithFallback({ boardId, callGoogleDrive, directSheets }, readDirect, readMcp) {
  if (boardId && directSheets) {
    try {
      return await readDirect(directSheets.forBoard(boardId));
    } catch (error) {
      if (error.code !== DIRECT_UNAVAILABLE) throw error;
    }
  }
  return readMcp(openBoard(boardId, callGoogleDrive));
}

async function notifyBoardAuthBlock({ boardId, callGoogleDrive, event }) {
  const sheet = openBoard(boardId, callGoogleDrive);
  const metadata = await sheet.getMetadata();
  const tab = metadata.sheets?.find(entry => entry.properties?.title === "Updates")?.properties;
  if (!Number.isInteger(tab?.sheetId)) throw new Error("Agent Tasks has no Updates tab.");
  const [header] = await sheet.readRange(tab.title, "A1:J1");
  const columns = (header || []).map(cell => cleanCell(cell).toLowerCase());
  if (!["date", "agent", "did", "changed", "next", "need"].every(field => columns.includes(field))) {
    throw new Error("The Agent Tasks Updates tab is missing a required header.");
  }
  const date = new Date(event.at).toISOString().slice(0, 10);
  const update = {
    date, agent: "AI-first OS",
    did: `Paused ${event.provider} dispatch after a sign-in check.`,
    changed: event.taskId ? `Preflight blocked worker start for ${event.taskId}.` : "Preflight blocked worker start.",
    next: "Retry after signing in.", need: event.message,
  };
  await sheet.appendRows(tab.sheetId, [columns.map(column => Object.hasOwn(update, column) ? update[column] : "")]);
}

const columnLetter = index => String.fromCharCode(65 + index);
const headerName = value => cleanCell(value).toLowerCase();
const doneHeaderName = value => headerName(value) === "completed in ct" ? "completed" : headerName(value);

async function readTabLayout(sheet, tab, fields, includeProject = false) {
  const { title, gridProperties } = tab;
  const rowCount = Math.min(Number(gridProperties?.rowCount) || 0, MAX_ROWS);
  const columnCount = Math.min(Number(gridProperties?.columnCount) || 0, MAX_COLUMNS);
  if (!rowCount || !columnCount) throw new Error("The Agent Tasks tab has no readable grid.");
  const [header] = await sheet.readRange(title, `A1:${columnLetter(columnCount - 1)}1`);
  const normalized = (header || []).map(title === DONE_TAB ? doneHeaderName : headerName);
  const indices = fields.map(field => normalized.indexOf(field));
  if (indices.includes(-1)) throw new Error("The Agent Tasks tab is missing a required header.");
  const projectIndex = includeProject ? normalized.indexOf("project") : -1;
  if (projectIndex !== -1) indices.push(projectIndex);
  return { rowCount, indices, normalized, projectIndex, limited: gridProperties.rowCount > MAX_ROWS };
}

async function readTaskMatches(sheet, tab, taskId) {
  const { rowCount, indices, normalized, limited } = await readTabLayout(sheet, tab, HEADERS.slice(0, 4));
  if (rowCount < 2) return { matches: [], limited };

  const idLetter = columnLetter(indices[0]);
  const ids = await sheet.readRange(tab.title, `${idLetter}2:${idLetter}${rowCount}`);
  const matchingRows = ids.flatMap((row, i) => cleanCell(row?.[0]).toUpperCase() === taskId ? [i + 2] : []);
  const completion = tab.title === DONE_TAB ? COMPLETION_COLUMNS.map(name => normalized.indexOf(name)) : [];
  const readIndices = [...indices, ...completion.filter(index => index >= 0)];
  const firstColumn = Math.min(...readIndices);
  const lastColumn = Math.max(...readIndices);
  const matches = await Promise.all(matchingRows.map(async number => {
    const [row] = await sheet.readRange(tab.title, `${columnLetter(firstColumn)}${number}:${columnLetter(lastColumn)}${number}`);
    const [id, title, assignee, status] = indices.map(index => cleanCell(row?.[index - firstColumn]));
    if (id.toUpperCase() !== taskId) throw new Error("The Agent Tasks row moved during lookup.");
    return { title, assignee, status, tab: tab.title, number,
      completion: completion.map(index => cleanCell(row?.[index - firstColumn])) };
  }));
  return { matches, limited };
}

async function readBoardTask({ taskId, ...board }) {
  const { tabs, results } = await readWithFallback(board, sheet => findTask(sheet, taskId, true), sheet => findTask(sheet, taskId));
  const matches = results.flatMap(result => result.matches);
  if (!matches.length) {
    const scope = results.some(result => result.limited)
      ? `I checked up to ${MAX_ROWS.toLocaleString("en-US")} rows per tab.`
      : `I checked ${tabs.map(tab => tab.title).join(" and ")}.`;
    return `I couldn’t find ${taskId} on Agent Tasks. ${scope}`;
  }
  if (matches.length > 1) {
    const rows = matches.map(task => `• ${task.tab}, row ${task.number} · ${task.title || "Untitled task"}`);
    return [`I found ${matches.length} entries for ${taskId}. Which one did you mean?`, ...rows].join("\n");
  }
  const { title, assignee, status, tab, completion = [] } = matches[0];
  const assigned = assignee ? `${taskId} is assigned to ${assignee}.` : `${taskId} has no assignee.`;
  const currentStatus = status || (tab === DONE_TAB ? DONE_TAB : "");
  const progress = currentStatus ? `It’s marked “${currentStatus}.”` : "The board has no status for it.";
  const [asked, completed, doneBy, completedAt] = completion;
  return [`${assigned} ${progress}\n${title || "Untitled task"}`,
    asked && asked !== title && `What was asked\n${asked}`, completed && `What was completed\n${completed}`,
    doneBy && `Done by ${doneBy}.`, completedAt && `Completion recorded ${completedAt}.`,
  ].filter(Boolean).join("\n");
}

async function findTask(sheet, taskId, direct = false) {
  const metadata = await sheet.getMetadata();
  const tabs = (metadata.sheets || []).map(tab => tab.properties)
    .filter(tab => [TAB, DONE_TAB].includes(tab?.title));
  if (!tabs.some(tab => tab.title === TAB)) throw new Error("The connected board has no Tasks tab.");

  const results = await Promise.all(tabs.map(async tab => {
    if (!direct) return readTaskMatches(sheet, tab, taskId);
    if (tab.title === DONE_TAB) return readProjectedArchivedMatches(sheet, tab, taskId);
    const { tasks, limited } = await readProjectedTasks(sheet, tab);
    return { matches: tasks.filter(task => task.id === taskId).map(task => ({ ...task, tab: TAB })), limited };
  }));
  return { tabs, results };
}

async function readProjectedArchivedMatches(sheet, tab, taskId) {
  const { columnCount } = readableGrid(tab);
  const last = columnLetter(Math.min(columnCount, DONE_COLUMNS.length) - 1);
  const matches = await readPagedRows(sheet, tab, last, header => {
    const names = header.map(doneHeaderName);
    const indices = HEADERS.slice(0, 4).map(field => names.indexOf(field));
    if (indices.includes(-1)) {
      if (columnCount > DONE_COLUMNS.length) throw projectedLayoutUnavailable();
      throw new Error("The Agent Tasks tab is missing a required header.");
    }
    const completion = COMPLETION_COLUMNS.map(name => names.indexOf(name));
    return row => {
      const [id, title, assignee, status] = indices.map(index => cleanCell(row[index]));
      return id.toUpperCase() === taskId ? { title, assignee, status, tab: tab.title,
        completion: completion.map(index => cleanCell(row[index])) } : null;
    };
  });
  return { matches, limited: false };
}

async function readBoardTasks({ includeOrder = true, includeProject = false, ...board } = {}) {
  return readWithFallback(board, async sheet => {
    const { tasks, limited } = await readProjectedTasks(sheet);
    return { tasks: tasks.filter(task => task.title).map(({ id, title, assignee, status, order }) => ({
      id, title, assignee: assignee || "Unassigned", status, order: includeOrder ? order : Infinity,
    })), limited };
  }, sheet => readMcpBoardTasks(sheet, includeOrder, includeProject));
}

async function readMcpBoardTasks(sheet, includeOrder, includeProject) {
  const metadata = await sheet.getMetadata();
  const taskSheet = metadata.sheets?.find(tab => tab.properties?.title === TAB)?.properties;
  if (!taskSheet) throw new Error("The connected board has no Tasks tab.");
  const fields = includeOrder ? HEADERS : HEADERS.slice(0, 4);
  const { rowCount, indices, projectIndex, limited } = await readTabLayout(sheet, taskSheet, fields, includeProject);
  if (rowCount === 1) return { tasks: [], limited };

  // Read only the needed fields. A contiguous range also keeps the desktop’s row fields in one sheet snapshot.
  const first = Math.min(...indices);
  const last = Math.max(...indices);
  let rows;
  if (!includeOrder && last - first + 1 === indices.length) {
    const block = await sheet.readRange(TAB, `${columnLetter(first)}2:${columnLetter(last)}${rowCount}`);
    rows = block.map(row => indices.map(index => row?.[index - first]));
  } else {
    const columns = await Promise.all(indices.map(index => {
      const letter = columnLetter(index);
      return sheet.readRange(TAB, `${letter}2:${letter}${rowCount}`);
    }));
    rows = columns[0].map((_, rowIndex) => columns.map(column => column[rowIndex]?.[0]));
  }
  const tasks = rows.map(row => {
    const [id, title, assignee, status, priority] = row.map(cleanCell);
    const order = includeOrder && priority && Number(priority) > 0 ? Number(priority) : Infinity;
    const project = projectIndex !== -1 ? cleanCell(row[fields.length]) : "";
    return { id: id.toUpperCase(), title, assignee: assignee || "Unassigned", status, order, ...(project ? { project } : {}) };
  }).filter(task => /^P\d+$/i.test(task.id) && task.title);
  return { tasks, limited };
}

async function readDispatchBoard(board) {
  const { stripLatestNote } = board;
  const { tasks, limited } = await readWithFallback(board, sheet => readProjectedDispatchBoard(sheet, stripLatestNote),
    sheet => readMcpDispatchBoard(sheet, stripLatestNote));
  return { tasks: tasks.filter(task => /^P[1-9]\d*$/.test(task.id)).map(({ number, ...task }) => task), limited };
}

async function getTasksTab(sheet) {
  return (await sheet.getMetadata()).sheets?.find(entry => entry.properties?.title === TAB)?.properties;
}

function readableGrid(tab) {
  const { rowCount, columnCount } = tab?.gridProperties || {};
  if (!Number.isInteger(rowCount) || rowCount < 1 || !Number.isInteger(columnCount) || columnCount < 1) {
    throw Object.assign(new Error("The board grid is unavailable."), { code: "BOARD_GRID_UNAVAILABLE" });
  }
  return { rowCount, columnCount };
}

function projectedLayoutUnavailable() {
  return Object.assign(new Error("The board layout cannot be read using the direct projection."), { code: DIRECT_UNAVAILABLE });
}

async function readProjectedDispatchBoard(sheet, stripLatestNote) {
  const tab = await getTasksTab(sheet);
  // A wider grid can contain dispatch holds or project exclusions beyond column J.
  if (readableGrid(tab).columnCount !== TASK_COLUMNS.length) throw projectedLayoutUnavailable();
  return readProjectedTasks(sheet, tab, stripLatestNote);
}

async function readProjectedTasks(sheet, taskTab, stripLatestNote) {
  const tab = taskTab || await getTasksTab(sheet);
  if (readableGrid(tab).columnCount < TASK_COLUMNS.length) throw projectedLayoutUnavailable();
  const tasks = await readPagedRows(sheet, tab, "J", header => {
    const names = header.map(cell => cleanCell(cell).toLowerCase());
    if (!TASK_COLUMNS.every(name => names.includes(name))) {
      throw Object.assign(new Error("The Tasks A–J grid is missing a required header."), { code: "BOARD_HEADERS_MISSING" });
    }
    return dispatchRowParser(header, stripLatestNote);
  });
  return { tasks, limited: false };
}

async function readPagedRows(sheet, tab, last, parseHeader) {
  const { rowCount } = tab.gridProperties;
  const matches = [];
  let parse;
  for (let start = 1; start <= rowCount; start += ROWS_PER_PAGE) {
    const end = Math.min(rowCount, start + ROWS_PER_PAGE - 1);
    const rows = await sheet.readRange(tab.title, `A${start}:${last}${end}`);
    if (rows.length > end - start + 1) {
      throw Object.assign(new Error("The board page exceeded its requested bounds."), { code: "GOOGLE_SHEETS_RESPONSE" });
    }
    let first = 0;
    if (!parse) {
      parse = parseHeader(rows[0] || []);
      first = 1;
    }
    // Google omits trailing blank rows. Keep paging through gaps using the grid bounds.
    for (let index = first; index < rows.length; index++) {
      const match = parse(rows[index]);
      if (match) matches.push({ ...match, number: start + index });
    }
  }
  return matches;
}

const lastDispatchColumn = columnCount => columnCount <= 26 ? columnLetter(columnCount - 1) : `A${columnLetter(columnCount - 27)}`;

async function readMcpDispatchBoard(sheet, stripLatestNote) {
  const tab = await getTasksTab(sheet);
  const { columnCount } = readableGrid(tab);
  // Do not dispatch from a truncated grid. A protection column could be outside it.
  if (columnCount > 52) return { tasks: [], limited: true };
  const tasks = await readPagedRows(sheet, tab, lastDispatchColumn(columnCount), header => dispatchRowParser(header, stripLatestNote));
  return { tasks, limited: false };
}

function handoffNoteFields(notes) {
  const fields = new Map();
  let label;
  for (const line of notes.split(/\r?\n/)) {
    const heading = /^[ \t]*([a-z][a-z ]*):[ \t]*(.*)$/i.exec(line);
    if (heading) {
      label = heading[1].trim().toLowerCase();
      fields.set(label, heading[2]);
    } else if (label === "spec" || label === "spec text" || label === "acceptance criteria") {
      fields.set(label, `${fields.get(label)}\n${line}`);
    }
  }
  return name => fields.get(name)?.trim() || "";
}

function taskTitleHandoff(title) {
  const suffixes = [];
  const withoutSuffixes = title.replace(/\[project\s*:\s*([^\]\r\n]+)\]/gi, (_, label) => {
    if (label.trim()) suffixes.push(label.trim());
    return " ";
  });
  const prefix = /^\s*project\s*:[ \t]*/i.exec(withoutSuffixes);
  if (!prefix) return { projects: suffixes, description: withoutSuffixes.trim() };

  // A period inside a name (like a version or hostname) is not a sentence boundary.
  const tail = withoutSuffixes.slice(prefix[0].length);
  const start = /^[a-z]:[\\/]/i.test(tail) ? 2 : 0;
  const boundary = tail.slice(start).search(/\.(?=\s|$)|\s+-\s|[()[\]:;,!?|–—\r\n]/);
  const end = boundary === -1 ? tail.length : start + boundary;
  const label = tail.slice(0, end).trim();
  const description = tail.slice(end).replace(/^\([^)\r\n]*\)/, "").replace(/^[\s.:;,!?|–—-]+/, "").trim();
  return { projects: [label, ...suffixes].filter(Boolean), description };
}

function dispatchRowParser(header, stripLatestNote) {
  const names = (header || []).map(cell => cleanCell(cell).toLowerCase());
  const indices = HEADERS.map(field => names.indexOf(field));
  const noteColumns = names.flatMap((name, index) => /\bnotes?\b/.test(name) ? [index] : []);
  if (HEADERS.slice(0, 4).some(name => names.filter(header => header === name).length !== 1) || !noteColumns.length) {
    throw Object.assign(new Error("The Tasks grid has missing or ambiguous dispatcher headers."), { code: "BOARD_HEADERS_MISSING" });
  }
  const flagColumns = names.flatMap((name, index) =>
    /^(?:hold|held|pinned|standing|recurring|reference|trial|type|category|kind|dispatch)$/.test(name) ? [index] : []);
  const handoffColumns = ["project", "from", "spec file", "spec text", "spec", "acceptance criteria", "result recipient"];
  const columns = new Map(handoffColumns.map(name => [name, names.indexOf(name)]));
  return row => {
    const [rawId, title, assignee, status, priority] = indices.map(index => cleanCell(row?.[index]));
    const id = rawId.toUpperCase();
    if (!/^P\d+$/.test(id)) return null;
    const flags = flagColumns.map(index => {
      const value = cleanCell(row[index]);
      if (names[index] === "dispatch" && /^(?:no|false|0|off|disabled|manual)$/i.test(value)) return "held";
      return /^(?:yes|true|x|1)$/i.test(value) ? names[index] : value;
    }).filter(Boolean).join(" ");
    const noteValues = noteColumns.map(index => {
      const note = String(row[index] ?? "");
      if (names[index] !== "latest note") return note.trim();
      return (stripLatestNote ? stripLatestNote(id, note) : note)
        .replace(/(?:^|\r?\n\r?\n)AI-first OS bad_handoff: [a-z_]+(?:, [a-z_]+)*(?=\r?\n\r?\n|$)/g, "").trim();
    }).filter(Boolean);
    const noteFields = noteValues.map(handoffNoteFields);
    const readField = (...labels) => labels.map(label => String(row[columns.get(label)] ?? "").trim()).find(Boolean)
      || labels.map(label => noteFields.map(readNote => readNote(label)).findLast(Boolean)).find(Boolean);
    const rawTitle = String(row[indices[1]] ?? "").trim();
    const { projects, description } = taskTitleHandoff(rawTitle);
    const titleFields = handoffNoteFields(description);
    const projectLabels = [...new Set([cleanCell(row[columns.get("project")]), ...projects,
      noteFields.map(readNote => readNote("project")).findLast(Boolean)].filter(Boolean))];
    const [project = "", ...projectMarkers] = projectLabels;
    const specFile = readField("spec file");
    const specText = readField("spec text", "spec") || titleFields("spec text") || titleFields("spec")
      || /(?:^|\burgent\s+|[.!?;|]\s+|\n)spec(?:\s+(?:text|[a-z]|\d+))?\s*:\s*(\S[\s\S]*)/i.exec(description)?.[1];
    const acceptanceCriteria = readField("acceptance criteria") || titleFields("acceptance criteria");
    const from = cleanCell(row[columns.get("from")]);
    const resultRecipient = readField("result recipient") || titleFields("result recipient") || from;
    const excludedProject = row.some((cell, index) => names[index] !== "latest note" && EXCLUDED_PROJECT.test(cell))
      || noteValues.some(note => EXCLUDED_PROJECT.test(note));
    return {
      id, title, assignee, status, order: Number(priority) > 0 ? Number(priority) : Infinity,
      project, notes: noteValues.join("\n"), flags,
      ...(description !== rawTitle ? { description } : {}),
      ...(projectMarkers.length ? { projectMarkers } : {}),
      ...(from ? { from } : {}),
      ...(specFile ? { specFile } : {}), ...(specText ? { specText } : {}),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}), ...(resultRecipient ? { resultRecipient } : {}),
      ...(excludedProject ? { excludedProject } : {}),
    };
  };
}

function isExcludedDispatchTask({ excludedProject, title, assignee, status, project, projectMarkers, notes, flags, specFile, specText, acceptanceCriteria, resultRecipient }) {
  return Boolean(excludedProject) || EXCLUDED_PROJECT.test([
    title, assignee, status, project, ...(projectMarkers || []), notes, flags, specFile, specText, acceptanceCriteria, resultRecipient,
  ].join(" "));
}

function dispatchFailureNote({ runId, failedAt, reason }) {
  return `AI-first OS dispatch failure (${runId}, ${new Date(failedAt).toISOString()})\n${reason}\nEnd of dispatch failure (${runId})`;
}

async function dispatchNoteTargets({ boardId, callGoogleDrive, ids, stripLatestNote }) {
  const sheet = openBoard(boardId, callGoogleDrive);
  const metadata = await sheet.getMetadata();
  const tab = metadata.sheets?.find(entry => entry.properties?.title === TAB)?.properties;
  const { columnCount } = readableGrid(tab);
  if (columnCount > 52 || !Number.isInteger(tab.sheetId)) return null;
  const last = lastDispatchColumn(columnCount);
  let column;
  let parse;
  let names;
  const matches = await readPagedRows(sheet, tab, last, header => {
    names = header.map(headerName);
    column = names.indexOf("latest note");
    if (column < 0 || names.lastIndexOf("latest note") !== column) {
      throw Object.assign(new Error("Expected one Latest note header in Tasks."), { code: "BOARD_HEADERS_MISSING" });
    }
    parse = dispatchRowParser(header, stripLatestNote);
    return row => {
      const task = parse(row);
      return task && ids.has(task.id) ? { id: task.id, previous: String(row[column] ?? "") } : null;
    };
  });
  return { sheet, metadata, tab, column, last, parse, names, matches };
}

async function archiveDispatchRows({ boardId, callGoogleDrive, tasks, stripLatestNote, beginWrite, now = Date.now }) {
  const eligible = tasks.filter(task => terminalBoardStatus(task.status) && !isExcludedDispatchTask(task));
  if (!eligible.length) return [];
  const byId = new Map(eligible.map(task => [task.id, task]));
  const targets = await dispatchNoteTargets({ boardId, callGoogleDrive, ids: new Set(byId.keys()), stripLatestNote });
  const done = targets?.metadata.sheets?.find(entry => entry.properties?.title === DONE_TAB)?.properties;
  if (!Number.isInteger(done?.sheetId) || done.sheetId === targets.tab.sheetId
      || readableGrid(done).columnCount < DONE_COLUMNS.length) {
    return [...byId.keys()].map(id => ({ id, code: "BOARD_ARCHIVE_UNAVAILABLE" }));
  }
  const { sheet, tab, last, parse, names, matches } = targets;
  let doneNames;
  const doneLast = lastDispatchColumn(Math.min(done.gridProperties.columnCount, 52));
  const archived = await readPagedRows(sheet, done, doneLast, header => {
    doneNames = header.map(doneHeaderName);
    if (!DONE_COLUMNS.every((name, index) => name === doneNames[index] && index === doneNames.lastIndexOf(name))) {
      throw Object.assign(new Error("Expected the Tasks and completion headers in Done A-N."), { code: "BOARD_HEADERS_MISSING" });
    }
    return row => {
      const id = cleanCell(row[0]).toUpperCase();
      return byId.has(id) ? { id } : null;
    };
  });
  const archivedIds = new Set(archived.map(({ id }) => id));
  const positions = new Map();
  for (const { id, number } of matches) positions.set(id, positions.has(id) ? null : number);
  const candidates = [];
  const issues = [];
  for (const [id, task] of byId) {
    const number = positions.get(id);
    if (number && !archivedIds.has(id)) candidates.push({ number, task });
    else issues.push({ id, code: "BOARD_ROW_UNAVAILABLE" });
  }
  if (!candidates.length) return issues;

  // Read all candidates in one request so checking a later row cannot stale an earlier check.
  const [[taskHeader], [doneHeader], ...fresh] = await sheet.readRanges([
    { sheet_name: TAB, range: `A1:${last}1` },
    { sheet_name: DONE_TAB, range: `A1:${doneLast}1` },
    ...candidates.map(({ number }) => ({ sheet_name: TAB, range: `A${number}:${last}${number}` })),
  ]);
  if (!isDeepStrictEqual(taskHeader?.map(headerName), names) || !isDeepStrictEqual(doneHeader?.map(doneHeaderName), doneNames)) {
    return [...issues, ...candidates.map(({ task }) => ({ id: task.id, code: "BOARD_HEADERS_CHANGED" }))];
  }
  const sourceNames = names.map(doneHeaderName);
  const sourceIndices = doneNames.map(name => sourceNames.indexOf(name));
  const rows = [];
  for (const [index, { number, task }] of candidates.entries()) {
    const [cells] = fresh[index];
    const current = cells && parse(cells);
    if (!isDeepStrictEqual(current, task) || isExcludedDispatchTask(current)) {
      issues.push({ id: task.id, code: "BOARD_ROW_UNAVAILABLE" });
      continue;
    }
    // A legacy Tasks column with no Done counterpart would lose its data in the move.
    const hasUnmappedData = cells.some((cell, column) => cleanCell(cell)
      && (!sourceNames[column] || !sourceIndices.includes(column)));
    if (hasUnmappedData) {
      issues.push({ id: task.id, code: "BOARD_ARCHIVE_COLUMNS_UNMAPPED" });
      continue;
    }
    const values = sourceIndices.map(column => cells[column] ?? "");
    const metadata = handoffNoteFields(current.notes);
    const [asked, completed, doneBy, completedAt] = values.slice(TASK_COLUMNS.length);
    const recordedStatus = /^cancell?ed$/i.test(current.status) ? "Canceled on Agent Tasks." : "Marked complete on Agent Tasks.";
    values.splice(TASK_COLUMNS.length, COMPLETION_COLUMNS.length,
      asked || metadata("what was asked") || current.title || "Task description was not recorded.",
      completed || metadata("what was completed") || current.notes || recordedStatus,
      doneBy || metadata("done by") || current.assignee || "Unrecorded",
      completedAt || centralTime.format(now()));
    rows.push({ number, values, task: current });
  }
  const confirmed = rows.filter(({ task }) => {
    if (beginWrite(task)) return true;
    issues.push({ id: task.id, code: "BOARD_ROW_UNAVAILABLE" });
    return false;
  });
  if (confirmed.length) {
    try {
      await sheet.moveRows(tab.sheetId, done.sheetId, confirmed.sort((a, b) => a.number - b.number));
    } catch (error) {
      for (const { task } of confirmed) issues.push({ id: task.id, code: error.code || "BOARD_WRITE_FAILED" });
    }
  }
  return issues;
}

async function writeDispatchFailure({ boardId, callGoogleDrive, report, stripLatestNote, beginWrite }) {
  const { task } = report;
  if (isExcludedDispatchTask(task)) return false;
  const targets = await dispatchNoteTargets({ boardId, callGoogleDrive, ids: new Set([task.id]), stripLatestNote });
  if (!targets) return false;
  const { sheet, tab, column, last, parse, matches } = targets;
  if (matches.length !== 1) return false;

  // Check identity and exclusions again at the current coordinates before the write.
  const { number } = matches[0];
  const [cells] = await sheet.readRange(TAB, `A${number}:${last}${number}`);
  if (!cells) return false;
  const current = parse(cells);
  if (current?.id !== task.id || terminalBoardStatus(current.status) || current.title !== task.title || current.assignee !== task.assignee
      || current.project !== (task.project || "") || current.specFile !== task.specFile || isExcludedDispatchTask(current)) return false;
  const previous = String(cells[column] ?? "");
  const entry = dispatchFailureNote(report);
  if (previous.includes(entry)) return true;
  if (report.writeStartedAt !== null || !beginWrite(current)) {
    throw Object.assign(new Error("The board write could not be confirmed."), { code: "BOARD_WRITE_UNCONFIRMED" });
  }
  await sheet.updateCells(tab.sheetId, number - 1, [{ column, value: previous ? `${previous}\n\n${entry}` : entry }]);
  return true;
}

async function writeDispatchBadHandoffs({ boardId, callGoogleDrive, reports, stripLatestNote, beginWrite }) {
  const eligible = reports.filter(({ task }) => !isExcludedDispatchTask(task));
  if (!eligible.length) return [];
  const targets = await dispatchNoteTargets({ boardId, callGoogleDrive, ids: new Set(eligible.map(({ task }) => task.id)), stripLatestNote });
  const issues = [];
  for (const report of eligible) {
    const { task, validationErrors } = report;
    try {
      const matches = targets?.matches.filter(row => row.id === task.id);
      if (matches?.length === 1) {
        const { sheet, tab, column, last, parse } = targets;
        const [{ number, previous }] = matches;
        const entry = `${BAD_HANDOFF_PREFIX}${validationErrors.join(", ")}`;
        if (previous.split(/\r?\n\r?\n/).includes(entry)) continue;

        // Verify the handoff again at the current row coordinates before appending.
        const [cells] = await sheet.readRange(TAB, `A${number}:${last}${number}`);
        const current = cells && parse(cells);
        if (current && !isExcludedDispatchTask(current) && isDeepStrictEqual(current, task) && beginWrite(report)) {
          const latest = String(cells[column] ?? "");
          if (!latest.split(/\r?\n\r?\n/).includes(entry)) {
            await sheet.updateCells(tab.sheetId, number - 1, [{ column, value: latest ? `${latest}\n\n${entry}` : entry }]);
          }
          continue;
        }
      }
      issues.push({ id: task.id, code: "BOARD_ROW_UNAVAILABLE" });
    } catch (error) {
      issues.push({ id: task.id, code: error.code || "BOARD_WRITE_FAILED" });
    }
  }
  return issues;
}

function boardProjectLabel(task, projects, labels = []) {
  if (task.project) return task.project;
  const title = task.title;
  const separator = title.indexOf(":");
  const heading = separator > 0 && separator <= 80 ? title.slice(0, separator) : "";
  const project = (heading && (resolveProject(heading, labels) || resolveProject(heading, projects)))
    || resolveProject(title, labels) || resolveProject(title, projects);
  return project?.name || null;
}

function boardProjectCatalog(projects) {
  const byProject = new Map();
  for (const project of projects) {
    const key = String(project.repo || project.name).toLowerCase();
    if (byProject.has(key)) {
      byProject.get(key).aliases.push(project.name, ...(project.aliases || []));
    } else {
      byProject.set(key, { name: project.name, repo: project.repo, aliases: [...(project.aliases || [])] });
    }
  }
  return [...byProject.values()];
}

function isUnfinished(task) {
  return /^(open|in progress|waiting on dom)$/i.test(task.status);
}

async function readBoardStatus({ intent = "overview", ...board } = {}) {
  const { tasks, limited } = await readBoardTasks(board);
  const ready = tasks.filter(task => /^(open|in progress)$/i.test(task.status));
  const waiting = tasks.filter(task => /^waiting on dom$/i.test(task.status));
  const scope = limited ? `Read the first ${MAX_ROWS.toLocaleString("en-US")} rows of the Tasks tab.` : "";
  if (intent === "waiting_on_owner") {
    const count = waiting.length;
    const counts = count === 1 ? "Agent Tasks has 1 task waiting on you." : `Agent Tasks has ${count} tasks waiting on you.`;
    const list = waiting.slice(0, MAX_WAITING_RESULTS).map(task => `• ${taskSummary(task)}`).join("\n");
    const more = count > MAX_WAITING_RESULTS ? `Showing the first ${MAX_WAITING_RESULTS} in board order.` : "";
    return [counts, list, more, scope].filter(Boolean).join("\n\n");
  }
  const counts = `Agent Tasks has ${ready.length} open or in progress and ${waiting.length} waiting on Dom.`;
  const nextByAssignee = new Map();
  for (const task of ready) {
    const key = task.assignee.toLowerCase();
    if (!nextByAssignee.has(key) || task.order < nextByAssignee.get(key).order) nextByAssignee.set(key, task);
  }
  const preview = [...nextByAssignee.values()].slice(0, 5).map(task => `• ${taskSummary(task)}`);
  const remaining = nextByAssignee.size - preview.length;
  const next = preview.length ? ["Next by assignee", ...preview, remaining ? `And ${remaining} more assignees.` : ""].filter(Boolean).join("\n") : "";
  return [counts, next, scope].filter(Boolean).join("\n\n");
}

module.exports = { boardQuestionIntent, boardTaskLookupId, readBoardStatus, readBoardTask, readBoardTasks, isUnfinished,
  boardProjectLabel, boardProjectCatalog, notifyBoardAuthBlock, readDispatchBoard, isExcludedDispatchTask, dispatchFailureNote,
  writeDispatchFailure, writeDispatchBadHandoffs, archiveDispatchRows, terminalBoardStatus };
