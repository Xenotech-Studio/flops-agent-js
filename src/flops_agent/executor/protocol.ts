/**
 * Server/executor dispatch protocol: message vocabulary and constructors.
 *
 * Mirror of Python `flops_agent/executor/protocol.py`.
 */

export const AUTH = "auth";
export const AUTH_OK = "auth_ok";
export const AUTH_FAIL = "auth_fail";
export const RUN_TOOL = "run_tool";
export const CANCEL_TOOL = "cancel_tool";
export const STREAM_CHUNK = "stream_chunk";
export const STREAM_META = "stream_meta";
export const RESULT = "result";
export const FAILED = "failed";
export const RESULT_ACK = "tool_result_ack";

export const INBOUND_TYPES: ReadonlySet<string> = new Set([
  STREAM_CHUNK,
  STREAM_META,
  RESULT,
  FAILED,
]);

export const TERMINAL_TYPES: ReadonlySet<string> = new Set([RESULT, FAILED]);

// ── Server → executor ──────────────────────────────────────────────────────

export function run_tool(
  task_id: string,
  tool_name: string,
  arguments_: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: RUN_TOOL,
    task_id,
    tool_name,
    arguments: arguments_,
    ...extra,
  };
}

export function cancel_tool(task_id: string): Record<string, unknown> {
  return { type: CANCEL_TOOL, task_id };
}

export function result_ack(task_id: string): Record<string, unknown> {
  return { type: RESULT_ACK, task_id };
}

export function auth_ok(device_id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: AUTH_OK, device_id, ...extra };
}

export function auth_fail(error: string): Record<string, unknown> {
  return { type: AUTH_FAIL, error };
}

// ── Executor → server ──────────────────────────────────────────────────────

export function auth(
  device_id: string,
  device_name: string,
  capabilities: Iterable<string>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: AUTH,
    device_id,
    device_name,
    capabilities: Array.from(capabilities),
    ...extra,
  };
}

export function stream_chunk(task_id: string, chunk: string): Record<string, unknown> {
  return { type: STREAM_CHUNK, task_id, chunk };
}

export function stream_meta(task_id: string, fields: Record<string, unknown>): Record<string, unknown> {
  return { type: STREAM_META, task_id, set: { ...fields } };
}

export function result(task_id: string, value: unknown): Record<string, unknown> {
  return { type: RESULT, task_id, result: value };
}

export function failed(task_id: string, error: string): Record<string, unknown> {
  return { type: FAILED, task_id, error };
}

export function task_id_of(message: Record<string, unknown>): string {
  const raw = message["task_id"];
  return raw !== null && raw !== undefined ? String(raw).trim() : "";
}

export function outcome_of(message: Record<string, unknown>): Record<string, unknown> {
  return {
    type: String(message["type"] ?? ""),
    task_id: task_id_of(message),
    result: message["result"] ?? null,
    error: message["error"] ?? null,
  };
}

export function outcome_to_tool_result(outcome: Record<string, unknown>): unknown {
  const mtype = outcome["type"];
  if (mtype === RESULT) {
    const value = outcome["result"];
    const isEmpty =
      value === null ||
      value === undefined ||
      value === false ||
      value === "" ||
      value === 0 ||
      (Array.isArray(value) && value.length === 0) ||
      (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
    return !isEmpty ? value : { success: true };
  }
  if (mtype === FAILED) {
    return { success: false, error: outcome["error"] || "Task failed" };
  }
  return null;
}
