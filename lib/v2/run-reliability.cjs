"use strict";

const STARTUP_TIMEOUT_MS = 120_000;
const MAX_RETRIES = 2;
const RETRYABLE_FAILURES = new Set(["transient", "timeout", "no_output", "worker_unavailable"]);
const TRANSIENT_CODES = new Set(["EAGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

function classifyRunError(error) {
  const code = error.code;
  const kind = code === "AGENT_STOP_UNCONFIRMED" ? "worker_stop_unconfirmed"
    : code === "AGENT_NO_OUTPUT" ? "no_output"
    : ["AGENT_TIMEOUT", "ETIMEDOUT"].includes(code) ? "timeout"
    : ["HARNESS_MISSING", "ENOENT", "EPIPE"].includes(code) ? "worker_unavailable"
    : ["AUTH_REQUIRED", "AUTH_EXPIRED"].includes(code) ? "auth_expired"
    : TRANSIENT_CODES.has(code) ? "transient" : "error";
  return { kind, reason: error.message || code || String(error) };
}

// Also inspect brief/board instructions. A lost process may never emit a final receipt.
const EXTERNAL_ACTION = /\b(?:git\s+push|npm\s+publish|gh\s+(?:release\s+(?:create|edit|upload|delete)|pr\s+(?:create|merge))|(?:deploy|publish|submit|send|release|post|upload|merge|refund|purchase|delete|approve|transfer|charge|reschedule)\s+(?:(?:a|an|the|this|that|these|those|our|your|it|all)\b|(?:to|on|via|into)\b)|(?:deploy|publish|submit|send|release|push)\s+\S+\s+(?:to|via|into)\b)\b/i;
const ACTION_REQUEST = /(?:^|[\n.!?;:]\s*|\b(?:and|then|please|to)\s+)(?:deploy|publish|submit|send|release|post|upload|refund|purchase|delete|approve|transfer|charge|reschedule)\b/i;
const REMOTE_COMMAND = /\b(?:vercel|netlify|flyctl|firebase|kubectl|terraform|aws|gcloud)\b[^\r\n]*\b(?:deploy|apply|delete|publish|put-object|create|update)\b|\b(?:POST|PATCH|PUT|DELETE)\s+https?:|\b(?:curl|gh\s+api)\b[^\r\n]*\s(?:-d|--data(?:-\w+)?|-F|-f|--form|--field|--raw-field|-T|--upload-file|--input|(?:-X|--method[=\s])\s*(?:POST|PATCH|PUT|DELETE))\b/i;

function mayPerformExternalAction(...texts) {
  return texts.some(text => typeof text === "string"
    && (EXTERNAL_ACTION.test(text) || ACTION_REQUEST.test(text) || REMOTE_COMMAND.test(text)));
}

function actionInEvent(provider, line) {
  let event;
  try { event = JSON.parse(line); } catch { return null; }
  if (provider === "codex") {
    if (event?.item?.type === "mcp_tool_call") return "external";
    if (event?.item?.type === "command_execution") return mayPerformExternalAction(event.item.command) ? "external" : "command";
  }
  if (provider === "claude" && event?.type === "assistant") {
    const tools = (event.message?.content || []).filter(part => part?.type === "tool_use");
    if (tools.some(tool => /^(?:mcp__|Agent$|Task$)/.test(tool.name) || mayPerformExternalAction(tool.input?.command))) return "external";
    if (tools.some(tool => /^(?:Bash|PowerShell)$/.test(tool.name))) return "command";
  }
  const tool = event?.step_update;
  const name = tool?.tool_name || tool?.tool_info?.name;
  if (provider === "antigravity" && event?.event === "step_update" && tool?.step_type === "tool") {
    if (/^(?:mcp|execute_url)/.test(name) || mayPerformExternalAction(tool.command, tool.tool_info?.command)) return "external";
    if (name === "run_command") return "command";
  }
  return null;
}

function externalActionReported(result) {
  return Boolean(result?.externalAction || result?.structured?.externalAction || result?.failure?.externalAction
    || (result?.ok !== true && result?.retryUnsafe)
    || result?.failure?.kind === "external_action_unconfirmed");
}

function unconfirmedAction(failure) {
  if (failure?.kind === "external_action_unconfirmed") return failure;
  return {
    kind: "external_action_unconfirmed",
    reason: ["External action outcome is unconfirmed. Verify it before running this assignment again.", failure?.reason]
      .filter(Boolean).join(" "),
  };
}

module.exports = {
  STARTUP_TIMEOUT_MS, MAX_RETRIES, RETRYABLE_FAILURES, classifyRunError,
  mayPerformExternalAction, actionInEvent, externalActionReported, unconfirmedAction,
};
