"use strict";

const STARTUP_TIMEOUT_MS = 120_000;
const MAX_RETRIES = 2;
const RETRYABLE_FAILURES = new Set(["transient", "timeout", "no_output", "worker_unavailable"]);
const TRANSIENT_CODES = new Set(["EAGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);

function classifyRunError(error) {
  const code = error.code;
  const kind = code === "AGENT_NO_OUTPUT" ? "no_output"
    : ["AGENT_TIMEOUT", "ETIMEDOUT"].includes(code) ? "timeout"
    : ["HARNESS_MISSING", "ENOENT", "EPIPE"].includes(code) ? "worker_unavailable"
    : ["AUTH_REQUIRED", "AUTH_EXPIRED"].includes(code) ? "auth_expired"
    : TRANSIENT_CODES.has(code) ? "transient" : "error";
  return { kind, reason: error.message || code || String(error) };
}

// Also inspect brief/board instructions. A lost process may never emit a final receipt.
const EXTERNAL_ACTION = /\b(?:git\s+push|npm\s+publish|gh\s+(?:release\s+create|pr\s+(?:create|merge))|(?:deploy|publish|submit|send|release|post|upload|merge|refund|purchase|delete|approve|transfer|charge|reschedule)\s+(?:(?:a|an|the|this|that|these|those|our|your|it|all)\b|(?:to|on|via|into)\b)|(?:deploy|publish|submit|send|release|push)\s+\S+\s+(?:to|via|into)\b)\b/i;
const ACTION_REQUEST = /(?:^|[\n.!?;:]\s*|\b(?:and|then|please|to)\s+)(?:deploy|publish|submit|send|release|post|upload|refund|purchase|delete|approve|transfer|charge|reschedule)\b/i;
const REMOTE_COMMAND = /\b(?:vercel|netlify|flyctl|firebase|kubectl|terraform|aws|gcloud)\b[^\r\n]*\b(?:deploy|apply|delete|publish|put-object|create|update)\b|\b(?:POST|PATCH|PUT|DELETE)\s+https?:|\bcurl\b[^\r\n]*\s(?:-d|--data(?:-\w+)?|-F|--form|-T|--upload-file|-X\s*(?:POST|PATCH|PUT|DELETE))\b/i;

function mayPerformExternalAction(...texts) {
  return texts.some(text => typeof text === "string"
    && (EXTERNAL_ACTION.test(text) || ACTION_REQUEST.test(text) || REMOTE_COMMAND.test(text)));
}

function externalActionInEvent(provider, line) {
  let event;
  try { event = JSON.parse(line); } catch { return false; }
  if (provider === "codex") {
    return event?.item?.type === "mcp_tool_call"
      || (event?.item?.type === "command_execution" && mayPerformExternalAction(event.item.command));
  }
  if (provider === "claude") {
    return event?.type === "assistant" && event.message?.content?.some(part => part?.type === "tool_use"
      && (/^(?:mcp__|Agent$|Task$)/.test(part.name) || mayPerformExternalAction(part.input?.command)));
  }
  const tool = event?.step;
  const name = tool?.tool_name || tool?.tool_info?.name;
  return event?.event === "step_update" && tool?.step_type === "tool"
    && (/^(?:mcp|execute_url)/.test(name) || mayPerformExternalAction(tool.command, tool.tool_info?.command)
      || (name === "run_command" && !tool.command && !tool.tool_info?.command));
}

function externalActionReported(result) {
  return Boolean(result?.externalAction || result?.structured?.externalAction || result?.failure?.externalAction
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
  mayPerformExternalAction, externalActionInEvent, externalActionReported, unconfirmedAction,
};
