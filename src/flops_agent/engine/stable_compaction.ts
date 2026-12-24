/**
 * Generation-scoped context projections. No persistence or provider dependencies.
 *
 * Mirror of Python `flops_agent/engine/stable_compaction.py`.
 */
import crypto from "node:crypto";
import type { MessageDict } from "../entities/session.js";
import type { CompactionRecord } from "../seams/compaction_store.js";
import {
  CompactionPolicy,
  ContextProjection,
  type FormatMetadata,
  ProjectionConfig,
  type ProjectionConfigOptions,
  SUMMARY_SYSTEM_TAG,
  _projected_message_weight,
  _projection_wire_tokens,
  adjust_tail_start_for_tool_protocol,
  build_context_projection,
  content_text_and_image_count,
  format_reinject_system_content,
  gather_recent_tool_results_for_reinject,
} from "./compaction.js";

export const STRATEGY_VERSION = "stable-tool-generations-v1";
export const STATE_KEY = "context_projection_state_v1";

export class ProjectionFailure extends Error {
  override readonly name = "ProjectionFailure";

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class SummaryFoldTelemetry {
  model_calls = 0;
  segmented_calls = 0;
  split_events = 0;
  max_depth = 0;
  initial_overflow = false;
}

const _PARAMETERS_BRAND = Symbol("flops_agent.stable_compaction.parameters");

const _PYTHON_FLOAT_PARAMETER_KEYS = new Set<string>([
  "cjk_chars_per_token",
  "global_calibration",
  "latin_chars_per_token",
  "safety_margin",
  "max_window_fraction",
  "min_tail_window_fraction",
  "min_window_fraction",
]);

function _formatPythonFloat(value: number): string {
  if (!Number.isFinite(value)) {
    return Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
  }
  if (Object.is(value, -0)) {
    return "-0.0";
  }
  const abs = Math.abs(value);
  if (abs !== 0 && (abs >= 1e16 || abs < 1e-4)) {
    const exp = value.toExponential();
    return exp.replace(/e([+-])(\d)$/, "e$10$2");
  }
  const s = JSON.stringify(value);
  return s.includes(".") || s.includes("e") || s.includes("E") ? s : `${s}.0`;
}

function _formatPythonNumber(value: number, forceFloat: boolean): string {
  if (forceFloat) {
    return _formatPythonFloat(value);
  }
  if (!Number.isFinite(value)) {
    return Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity";
  }
  if (Object.is(value, -0)) {
    return "-0.0";
  }
  // Exact safe integers stay integers (e.g. {"safety_margin": 2} -> 2); floats (including 1e-5 and >= 1e16) match Python repr/json.dumps
  if (Number.isSafeInteger(value)) {
    return String(value);
  }
  return _formatPythonFloat(value);
}

function _isParametersObject(obj: Record<string | symbol, unknown>): boolean {
  if (obj[_PARAMETERS_BRAND] === true) {
    return true;
  }
  const keys = Object.keys(obj);
  if (keys.length !== 3) {
    return false;
  }
  if (obj["renderer"] !== STRATEGY_VERSION) {
    return false;
  }
  const proj = obj["projection"];
  const comp = obj["compaction"];
  return (
    proj !== null &&
    typeof proj === "object" &&
    !Array.isArray(proj) &&
    comp !== null &&
    typeof comp === "object" &&
    !Array.isArray(comp)
  );
}

function _canonicalJson(value: unknown, key?: string, inParameters: boolean = false): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "number") {
    const forceFloat = Boolean(inParameters && key && _PYTHON_FLOAT_PARAMETER_KEYS.has(key));
    return _formatPythonNumber(value, forceFloat);
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => _canonicalJson(item, undefined, inParameters)).join(",") + "]";
  }
  if (typeof value === "object") {
    const obj = value as Record<string | symbol, unknown>;
    const nextInParams = inParameters || _isParametersObject(obj);
    const keys = Object.keys(obj).sort();
    return (
      "{" +
      keys
        .map((k) => `${JSON.stringify(k)}:${_canonicalJson(obj[k], k, nextInParams)}`)
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(String(value));
}

export function digest(value: unknown): string {
  return crypto.createHash("sha256").update(_canonicalJson(value), "utf8").digest("hex");
}

const _PROJECTION_DATA_FIELDS: ReadonlyArray<keyof ProjectionConfigOptions> = [
  "cjk_chars_per_token",
  "latin_chars_per_token",
  "image_tokens",
  "safety_margin",
  "global_calibration",
  "tool_soft_trim_enabled",
  "tool_soft_trim_max_chars",
  "tool_soft_trim_head_chars",
  "tool_soft_trim_tail_chars",
  "tool_soft_trim_exempt_names",
  "proj_recency_grading_enabled",
  "proj_recent_tool_full_count",
  "proj_recent_tool_full_max_chars",
  "proj_tool_stub_after_count",
  "proj_tool_stub_min_chars",
  "proj_recent_image_keep",
  "user_msg_soft_trim_enabled",
  "user_msg_soft_trim_max_chars",
  "user_latest_msg_min_chars",
  "user_msg_soft_trim_exempt_meta",
  "user_soft_trim_exempt_field",
  "toolcall_args_soft_trim_enabled",
  "toolcall_args_soft_trim_max_chars",
];

const _OMIT_IF_DEFAULT_PROJECTION_FIELDS: Readonly<Record<string, unknown>> = {
  user_soft_trim_exempt_field: "isMeta",
};

const _VALID_SERIALIZED_PROJECTION_FIELDS = new Set<string>(_PROJECTION_DATA_FIELDS);

export function parameters(config: ProjectionConfig, policy: CompactionPolicy): Record<string, unknown> {
  const projection: Record<string, unknown> = {};
  for (const field of _PROJECTION_DATA_FIELDS) {
    const val = config[field];
    if (
      Object.prototype.hasOwnProperty.call(_OMIT_IF_DEFAULT_PROJECTION_FIELDS, field) &&
      val === _OMIT_IF_DEFAULT_PROJECTION_FIELDS[field]
    ) {
      continue;
    }
    projection[field] = val instanceof Set ? Array.from(val).sort() : val;
  }
  const out = {
    projection,
    compaction: { ...policy },
    renderer: STRATEGY_VERSION,
  };
  Object.defineProperty(out, _PARAMETERS_BRAND, { value: true, enumerable: false });
  return out;
}

export function tool_identity(index: number, message: MessageDict): string {
  return digest([index, message["role"] ?? null, message["tool_call_id"] ?? null]);
}

const _DIGEST_KEYS = ["role", "content", "tool_calls", "tool_call_id", "reasoning_content", "thinking", "reasoning"] as const;
const _NULLABLE_DIGEST_KEYS = ["content", "tool_calls", "tool_call_id", "reasoning_content"] as const;

export const HISTORY_DIGEST_VERSION = 2;
export const IDENTITY_DIGEST_VERSION = 3;
export const VERIFIED_DIGEST_VERSIONS: readonly number[] = [HISTORY_DIGEST_VERSION, IDENTITY_DIGEST_VERSION];
export const SUMMARY_CHECKPOINT_LIMIT = 16;

const _CHAIN_SEED = crypto.createHash("sha256").update("flops-history-chain-v2", "utf8").digest("hex");

export function history_digest(messages: ReadonlyArray<MessageDict>): string {
  const projected = messages.map((msg) => {
    const out: Record<string, unknown> = {};
    for (const key of _DIGEST_KEYS) {
      if (Object.prototype.hasOwnProperty.call(msg, key)) {
        out[key] = msg[key];
      }
    }
    return out;
  });
  return digest(projected);
}

function _canonical_message(message: MessageDict): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of _DIGEST_KEYS) {
    const val = message[key];
    if (val !== null && val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

export function message_identity(message: MessageDict, identity_field: string): string | null {
  const value = message[identity_field];
  return typeof value === "string" && value ? value : null;
}

const _PENDING_IDENTITY_DIGEST = digest(["pending-identity"]);

export function message_digest(message: MessageDict, identity_field: string | null = null): string {
  if (identity_field !== null) {
    const identity = message_identity(message, identity_field);
    return identity !== null ? digest(["identity", identity]) : _PENDING_IDENTITY_DIGEST;
  }
  return digest(_canonical_message(message));
}

function _chain_step(previous: string, message: MessageDict, identity_field: string | null = null): string {
  const buf = Buffer.concat([
    Buffer.from(previous, "hex"),
    Buffer.from(message_digest(message, identity_field), "hex"),
  ]);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function chain_digest(
  messages: ReadonlyArray<MessageDict>,
  start: number = 0,
  end?: number | null,
  options?: { seed?: string | null; identity_field?: string | null },
): string {
  let value = options?.seed || _CHAIN_SEED;
  const hi = end == null ? messages.length : Math.min(end, messages.length);
  const identity_field = options?.identity_field ?? null;
  for (let i = Math.max(0, start); i < hi; i++) {
    value = _chain_step(value, messages[i]!, identity_field);
  }
  return value;
}

export function chain_digests_at(
  messages: ReadonlyArray<MessageDict>,
  ends: ReadonlyArray<number>,
  options?: { identity_field?: string | null },
): Map<number, string> {
  const wanted = Array.from(new Set(ends.filter((e) => e >= 0 && e <= messages.length))).sort((a, b) => a - b);
  const out = new Map<number, string>();
  let value = _CHAIN_SEED;
  let position = 0;
  const identity_field = options?.identity_field ?? null;
  for (const end of wanted) {
    for (let i = position; i < end; i++) {
      value = _chain_step(value, messages[i]!, identity_field);
    }
    position = end;
    out.set(end, value);
  }
  return out;
}

export function identity_field_of(state: Record<string, unknown>): string | null {
  if (state["history_digest_version"] !== IDENTITY_DIGEST_VERSION) {
    return null;
  }
  const field = state["history_identity_field"];
  if (typeof field !== "string" || !field) {
    throw new ProjectionFailure("context_identity_field_missing");
  }
  return field;
}

function _require_identities(
  messages: ReadonlyArray<MessageDict>,
  end: number,
  identity_field: string | null,
  start: number = 0,
): void {
  if (identity_field === null) return;
  const hi = Math.min(end, messages.length);
  for (let i = Math.max(0, start); i < hi; i++) {
    if (message_identity(messages[i]!, identity_field) === null) {
      throw new ProjectionFailure("history_identity_incomplete");
    }
  }
}

export function history_digest_v2(messages: ReadonlyArray<MessageDict>): string {
  return chain_digest(messages);
}

export class HistoryVerdict {
  readonly status: string;
  readonly legacy: boolean;
  readonly fallback: Record<string, unknown> | null;

  constructor(status: string, legacy: boolean, fallback: Record<string, unknown> | null = null) {
    this.status = status;
    this.legacy = legacy;
    this.fallback = fallback;
    Object.freeze(this);
  }
}

function _legacy_views(messages: ReadonlyArray<MessageDict>): MessageDict[][] {
  const raw = [...messages];
  const as_storage = raw.map((msg) => {
    const base: Record<string, unknown> = {};
    for (const k of _NULLABLE_DIGEST_KEYS) base[k] = null;
    return { ...base, ...msg };
  });
  const stripped = raw.map((msg) => _canonical_message(msg));
  const runner = stripped.map((m) =>
    m["role"] === "assistant" && m["tool_calls"] && !("content" in m) ? { ...m, content: null } : m,
  );
  return [raw, as_storage, stripped, runner];
}

export function history_matches(state: Record<string, unknown>, messages: ReadonlyArray<MessageDict>): boolean {
  const count = Math.trunc(Number(state["boundary_count"]));
  const start = Math.trunc(Number(state["tail_start"]));
  if (messages.length < count || start < 0 || start > count) {
    return false;
  }
  const ver = Number(state["history_digest_version"]);
  if (VERIFIED_DIGEST_VERSIONS.includes(ver)) {
    const field = identity_field_of(state);
    if (chain_digest(messages, start, count, { identity_field: field }) !== state["boundary_history_sha256"]) {
      return false;
    }
    const last = state["prefix_last_message_sha256"];
    return start === 0 || last == null || message_digest(messages[start - 1]!, field) === last;
  }
  const expected = state["boundary_history_sha256"];
  const tail_slice = messages.slice(start, count);
  return _legacy_views(tail_slice).some((view) => history_digest(view) === expected);
}

export type PrefixSource = (() => ReadonlyArray<MessageDict>) | null | undefined;
export type PrepareMessage = (msg: MessageDict) => MessageDict;

function _full(messages: ReadonlyArray<MessageDict>, prefix_messages?: PrefixSource): ReadonlyArray<MessageDict> {
  const full = prefix_messages ? prefix_messages() : messages;
  if (full.length !== messages.length) {
    throw new ProjectionFailure("prefix_view_length_mismatch");
  }
  return full;
}

function _checkpoints(state: Record<string, unknown>): Array<Record<string, unknown>> {
  const raw = state["summary_checkpoints"];
  return Array.isArray(raw) ? raw.map((cp) => ({ ...(cp as Record<string, unknown>) })) : [];
}

function _checkpoint(record: CompactionRecord, prefix_sha256: string): Record<string, unknown> {
  return {
    summary_id: record.id,
    covers_exclusive_end: Math.trunc(record.covers_exclusive_end),
    prefix_sha256,
  };
}

function _boundary_fields(
  messages: ReadonlyArray<MessageDict>,
  start: number,
  prefix_sha256: string,
  identity_field: string | null = null,
): Record<string, unknown> {
  const fields_: Record<string, unknown> = {
    history_digest_version: identity_field ? IDENTITY_DIGEST_VERSION : HISTORY_DIGEST_VERSION,
    boundary_count: messages.length,
    boundary_history_sha256: chain_digest(messages, start, null, { identity_field }),
    prefix_history_sha256: prefix_sha256,
    prefix_last_message_sha256: start > 0 ? message_digest(messages[start - 1]!, identity_field) : null,
  };
  if (identity_field) {
    fields_["history_identity_field"] = identity_field;
  }
  return fields_;
}

export function check_history(
  state: Record<string, unknown>,
  messages: ReadonlyArray<MessageDict>,
  options?: { prefix_messages?: PrefixSource; prefix_verified?: boolean },
): HistoryVerdict {
  const legacy = !VERIFIED_DIGEST_VERSIONS.includes(Number(state["history_digest_version"]));
  const start = Math.trunc(Number(state["tail_start"]));
  const matches = history_matches(state, messages);
  if (legacy) {
    if (matches) return new HistoryVerdict("match", legacy);
    return new HistoryVerdict(messages.length < start ? "prefix_changed" : "unverifiable", legacy);
  }
  if (start === 0) {
    return new HistoryVerdict(matches ? "match" : "tail_rewritten", legacy);
  }
  const field = identity_field_of(state);
  if (options?.prefix_verified && field !== null && messages.length >= start) {
    const last = state["prefix_last_message_sha256"];
    if (last == null || message_digest(messages[start - 1]!, field) === last) {
      return new HistoryVerdict(matches ? "match" : "tail_rewritten", legacy);
    }
  }
  const full = field !== null ? messages : _full(messages, options?.prefix_messages);
  const checkpoints = _checkpoints(state);
  const ends = [start, ...checkpoints.map((cp) => Math.trunc(Number(cp["covers_exclusive_end"])))];
  _require_identities(full, Math.min(Math.max(...ends), full.length), field);
  const digests = chain_digests_at(full, ends, { identity_field: field });
  if (digests.get(start) === state["prefix_history_sha256"]) {
    return new HistoryVerdict(matches ? "match" : "tail_rewritten", legacy);
  }
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    const cp = checkpoints[i]!;
    const end = Math.trunc(Number(cp["covers_exclusive_end"]));
    if (digests.get(end) === cp["prefix_sha256"] && end < start) {
      return new HistoryVerdict("prefix_changed", legacy, { ...cp });
    }
  }
  return new HistoryVerdict("prefix_changed", legacy);
}

export function upgrade_legacy_state(
  state: Record<string, unknown>,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  options?: { prefix_messages?: PrefixSource },
): Record<string, unknown> {
  if (VERIFIED_DIGEST_VERSIONS.includes(Number(state["history_digest_version"]))) {
    return state;
  }
  if (!history_matches(state, messages)) {
    throw new ProjectionFailure("history_changed_since_context_boundary");
  }
  const start = Math.trunc(Number(state["tail_start"]));
  const count = Math.trunc(Number(state["boundary_count"]));
  const full = _full(messages, options?.prefix_messages);
  const ends = active ? [start, Math.trunc(active.covers_exclusive_end)] : [start];
  const digests = chain_digests_at(full, ends);
  const upgraded: Record<string, unknown> = {
    ...state,
    ..._boundary_fields(messages.slice(0, count), start, digests.get(start)!),
  };
  const checkpoints: Array<Record<string, unknown>> = [];
  if (active && digests.has(Math.trunc(active.covers_exclusive_end))) {
    checkpoints.push(_checkpoint(active, digests.get(Math.trunc(active.covers_exclusive_end))!));
  }
  upgraded["summary_checkpoints"] = checkpoints;
  return upgraded;
}

export function adopt_identity(
  state: Record<string, unknown>,
  messages: ReadonlyArray<MessageDict>,
  identity_field: string,
  options?: { prefix_messages?: PrefixSource },
): Record<string, unknown> {
  if (!identity_field) {
    throw new RangeError("identity_field is required");
  }
  if (state["history_digest_version"] === IDENTITY_DIGEST_VERSION) {
    if (identity_field_of(state) !== identity_field) {
      throw new ProjectionFailure("context_identity_field_changed");
    }
    return state;
  }
  if (state["history_digest_version"] !== HISTORY_DIGEST_VERSION) {
    throw new ProjectionFailure("context_boundary_unverifiable");
  }
  if (check_history(state, messages, { prefix_messages: options?.prefix_messages }).status !== "match") {
    throw new ProjectionFailure("history_changed_since_context_boundary");
  }
  const start = Math.trunc(Number(state["tail_start"]));
  const count = Math.trunc(Number(state["boundary_count"]));
  _require_identities(messages, count, identity_field);
  const checkpoints = _checkpoints(state);
  const ends = [start, ...checkpoints.map((cp) => Math.trunc(Number(cp["covers_exclusive_end"])))];
  const content = chain_digests_at(_full(messages, options?.prefix_messages), ends);
  const identities = chain_digests_at(messages, ends, { identity_field });
  const kept = checkpoints
    .filter((cp) => {
      const end = Math.trunc(Number(cp["covers_exclusive_end"]));
      return content.get(end) === cp["prefix_sha256"];
    })
    .map((cp) => {
      const end = Math.trunc(Number(cp["covers_exclusive_end"]));
      return { ...cp, prefix_sha256: identities.get(end)! };
    });
  return {
    ...state,
    ..._boundary_fields(messages.slice(0, count), start, identities.get(start)!, identity_field),
    summary_checkpoints: kept,
    identity_adopted_from: HISTORY_DIGEST_VERSION,
  };
}

function _uuidHex(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function reanchor_state(
  state: Record<string, unknown>,
  messages: ReadonlyArray<MessageDict>,
  options?: { reason?: string },
): Record<string, unknown> {
  if (!VERIFIED_DIGEST_VERSIONS.includes(Number(state["history_digest_version"]))) {
    throw new ProjectionFailure("context_boundary_unverifiable");
  }
  const field = identity_field_of(state);
  const start = Math.trunc(Number(state["tail_start"]));
  if (start < 0 || start > messages.length || adjust_tail_start_for_tool_protocol(messages, start) !== start) {
    throw new ProjectionFailure("invalid_context_tail_boundary");
  }
  const old_tiers = (state["tool_tiers"] ?? {}) as Record<string, string>;
  const tiers: Record<string, string> = {};
  for (let i = start; i < messages.length; i++) {
    if (messages[i]?.["role"] === "tool") {
      const ident = tool_identity(i, messages[i]!);
      if (ident in old_tiers) {
        tiers[ident] = old_tiers[ident]!;
      }
    }
  }
  const next: Record<string, unknown> = {
    ...state,
    generation: Math.trunc(Number(state["generation"])) + 1,
    projection_id: _uuidHex(),
    reason: options?.reason ?? "history_rewritten",
    tool_tiers: tiers,
    ..._boundary_fields(messages, start, String(state["prefix_history_sha256"]), field),
  };
  delete next["committed_tokens"];
  delete next["target_missed"];
  return next;
}

export function rebase_state(
  config: ProjectionConfig,
  state: Record<string, unknown>,
  messages: ReadonlyArray<MessageDict>,
  record: CompactionRecord | null,
  options?: { prefix_messages?: PrefixSource; reason?: string },
): Record<string, unknown> {
  const start = record ? Math.trunc(record.covers_exclusive_end) : 0;
  const field = identity_field_of(state);
  const full = _full(messages, options?.prefix_messages);
  if (record !== null && start > full.length) {
    throw new ProjectionFailure("summary_checkpoint_mismatch");
  }
  if (start > full.length || adjust_tail_start_for_tool_protocol(messages, start) !== start) {
    throw new ProjectionFailure("invalid_context_tail_boundary");
  }
  _require_identities(messages, start, field);
  const prefix = chain_digests_at(field ? messages : full, [start], { identity_field: field }).get(start)!;
  const checkpoints = _checkpoints(state);
  const kept = checkpoints.filter((cp) => Math.trunc(Number(cp["covers_exclusive_end"])) <= start);
  if (record !== null) {
    const matched = kept.some((cp) => cp["summary_id"] === record.id && cp["prefix_sha256"] === prefix);
    if (!matched) {
      throw new ProjectionFailure("summary_checkpoint_mismatch");
    }
  }
  const tiers = config.compute_tool_tiers(full, { start });
  const tiersObj: Record<string, string> = {};
  for (const [i, tier] of tiers.entries()) {
    if (i >= start) tiersObj[tool_identity(i, messages[i]!)] = tier;
  }
  const next: Record<string, unknown> = {
    ...state,
    generation: Math.trunc(Number(state["generation"])) + 1,
    projection_id: _uuidHex(),
    reason: options?.reason ?? "summarized_history_rewritten",
    active_summary_id: record ? record.id : null,
    tail_start: start,
    tool_tiers: tiersObj,
    reinject_indices: [],
    summary_checkpoints: kept,
    ..._boundary_fields(field ? messages : full, start, prefix, field),
  };
  delete next["committed_tokens"];
  delete next["target_missed"];
  return next;
}

export class FrozenConfig extends ProjectionConfig {
  tiers_by_identity: Record<string, string> | null;

  constructor(options: ProjectionConfigOptions & { tiers_by_identity?: Record<string, string> | null } = {}) {
    super(options);
    this.tiers_by_identity = options.tiers_by_identity ?? null;
  }

  override compute_tool_tiers(
    messages: ReadonlyArray<MessageDict>,
    options?: { start?: number; end?: number | null },
  ): Map<number, string> {
    const frozen = this.tiers_by_identity ?? {};
    const lo = Math.max(0, Math.trunc(options?.start ?? 0));
    const hi = options?.end == null ? messages.length : Math.min(Math.trunc(options.end), messages.length);
    const out = new Map<number, string>();
    for (let i = lo; i < hi; i++) {
      const msg = messages[i];
      if (msg && msg["role"] === "tool") {
        out.set(i, frozen[tool_identity(i, msg)] ?? "full");
      }
    }
    return out;
  }

  override apply_image_recency_policy(llm_msgs: MessageDict[], _keep?: number | null): MessageDict[] {
    return llm_msgs;
  }
}

export function frozen_config(config: ProjectionConfig, state: Record<string, unknown>): FrozenConfig {
  if (state["strategy_version"] !== STRATEGY_VERSION || state["schema_version"] !== 1) {
    throw new ProjectionFailure("unsupported_context_strategy");
  }
  const params_raw = state["parameters"];
  if (!params_raw || typeof params_raw !== "object" || Array.isArray(params_raw)) {
    throw new ProjectionFailure("unsupported_projection_parameters");
  }
  const saved_raw = (params_raw as Record<string, unknown>)["projection"];
  if (!saved_raw || typeof saved_raw !== "object" || Array.isArray(saved_raw)) {
    throw new ProjectionFailure("unsupported_projection_parameters");
  }
  const saved = saved_raw as Record<string, unknown>;
  const unknown = Object.keys(saved)
    .filter((k) => !_VALID_SERIALIZED_PROJECTION_FIELDS.has(k))
    .sort();
  if (unknown.length > 0) {
    throw new ProjectionFailure(`unsupported_projection_parameters:${unknown.join(",")}`);
  }
  const tiers_raw = state["tool_tiers"];
  if (tiers_raw !== undefined && tiers_raw !== null && (typeof tiers_raw !== "object" || Array.isArray(tiers_raw))) {
    throw new ProjectionFailure("invalid_projection_parameters");
  }
  const opts: Record<string, unknown> = {};
  for (const field of _PROJECTION_DATA_FIELDS) {
    opts[field] = config[field];
  }
  Object.assign(opts, _OMIT_IF_DEFAULT_PROJECTION_FIELDS);
  Object.assign(opts, saved);
  opts["sanitize_tool_content"] = config.sanitize_tool_content;
  opts["sanitize_tool_text"] = config.sanitize_tool_text;
  opts["user_soft_trim_exempt_predicate"] = config.user_soft_trim_exempt_predicate;
  const exempt_raw = opts["tool_soft_trim_exempt_names"];
  if (
    typeof exempt_raw === "string" ||
    exempt_raw === null ||
    exempt_raw === undefined ||
    typeof (exempt_raw as Iterable<unknown>)[Symbol.iterator] !== "function"
  ) {
    throw new ProjectionFailure("invalid_projection_parameters");
  }
  opts["tool_soft_trim_exempt_names"] = new Set(Array.from(exempt_raw as Iterable<string>));
  return new FrozenConfig({
    ...(opts as ProjectionConfigOptions),
    tiers_by_identity: (tiers_raw as Record<string, string>) ?? null,
  });
}

export function trace(state: Record<string, unknown>): Record<string, unknown> {
  const keys = [
    "strategy_version",
    "schema_version",
    "parameters_sha256",
    "generation",
    "projection_id",
    "reason",
    "active_summary_id",
    "tail_start",
    "boundary_count",
    "target_tokens",
    "committed_tokens",
  ];
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in state) out[key] = state[key];
  }
  return out;
}

export function initial_state(
  config: ProjectionConfig,
  policy: CompactionPolicy,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  options: {
    format_metadata: FormatMetadata;
    window_usable?: number;
    fixed_overhead_tokens?: number;
    prefix_messages?: PrefixSource;
    identity_field?: string | null;
  },
): Record<string, unknown> {
  const window_usable = options.window_usable ?? 0;
  const fixed_overhead_tokens = options.fixed_overhead_tokens ?? 0;
  const identity_field = options.identity_field ?? null;
  const legacy = messages.length > 1 || active !== null;
  const selected = build_context_projection(config, messages, active, {
    format_metadata: options.format_metadata,
    min_tail_tokens: policy.verbatim_min_tail_tokens(window_usable),
    min_tail_messages: policy.verbatim_min_tail_messages,
    max_total_tokens: policy.verbatim_hard_max_tokens(window_usable),
    fixed_overhead_tokens,
  });
  const params = parameters(config, policy);
  const tiers = legacy ? config.compute_tool_tiers(messages, { start: selected.tail_start }) : new Map<number, string>();
  const tool_tiers: Record<string, string> = {};
  for (const [i, tier] of tiers.entries()) {
    if (i >= selected.tail_start) tool_tiers[tool_identity(i, messages[i]!)] = tier;
  }
  const state: Record<string, unknown> = {
    schema_version: 1,
    strategy_version: STRATEGY_VERSION,
    generation: 0,
    projection_id: _uuidHex(),
    reason: legacy ? "legacy_adoption" : "new_session",
    parameters: params,
    parameters_sha256: digest(params),
    active_summary_id: active ? active.id : null,
    tail_start: selected.tail_start,
    tool_tiers,
    reinject_indices: [],
  };
  const start = selected.tail_start;
  const ends = active ? [start, Math.trunc(active.covers_exclusive_end)] : [start];
  let digests: Map<number, string>;
  if (identity_field) {
    _require_identities(messages, Math.max(...ends), identity_field);
    digests = chain_digests_at(messages, ends, { identity_field });
  } else {
    digests = chain_digests_at(_full(messages, options.prefix_messages), ends);
  }
  Object.assign(state, _boundary_fields(messages, start, digests.get(start)!, identity_field));
  state["summary_checkpoints"] =
    active && digests.has(Math.trunc(active.covers_exclusive_end))
      ? [_checkpoint(active, digests.get(Math.trunc(active.covers_exclusive_end))!)]
      : [];
  return state;
}

export class StableProjection extends ContextProjection {
  policy_trace: Record<string, unknown> | null;

  constructor(
    options: ConstructorParameters<typeof ContextProjection>[0] & { policy_trace?: Record<string, unknown> | null },
  ) {
    super(options);
    this.policy_trace = options.policy_trace ?? null;
  }
}

export function validate_history(
  state: Record<string, unknown>,
  messages: ReadonlyArray<MessageDict>,
  options?: { prefix_messages?: PrefixSource; prefix_verified?: boolean },
): void {
  if (check_history(state, messages, options).status !== "match") {
    throw new ProjectionFailure("history_changed_since_context_boundary");
  }
}

function _makeLazyView(
  raw: ReadonlyArray<MessageDict>,
  prepared: Map<number, MessageDict>,
): ReadonlyArray<MessageDict> {
  return new Proxy(raw as MessageDict[], {
    get(target, prop, receiver) {
      if (typeof prop === "string") {
        const num = Number(prop);
        if (Number.isInteger(num) && num >= 0 && num < target.length && String(num) === prop) {
          const hit = prepared.get(num);
          return hit !== undefined ? hit : target[num];
        }
      }
      if (prop === "slice") {
        return (start?: number, end?: number) => {
          const n = target.length;
          let lo = start === undefined ? 0 : start < 0 ? Math.max(0, n + start) : Math.min(n, start);
          let hi = end === undefined ? n : end < 0 ? Math.max(0, n + end) : Math.min(n, end);
          const out: MessageDict[] = [];
          for (let i = lo; i < hi; i++) {
            const hit = prepared.get(i);
            out.push(hit !== undefined ? hit : target[i]!);
          }
          return out;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

class _LazyHistory {
  readonly prepare: PrepareMessage;
  readonly ready_from: number;
  private readonly _raw: ReadonlyArray<MessageDict>;
  private readonly _prepared = new Map<number, MessageDict>();
  readonly view: ReadonlyArray<MessageDict>;

  constructor(messages: ReadonlyArray<MessageDict>, ready_from: number, prepare: PrepareMessage) {
    this.prepare = prepare;
    const n = messages.length;
    let ready = Math.max(0, Math.min(Math.trunc(ready_from), n));
    while (ready > 0 && ready < n && messages[ready]?.["role"] === "tool") {
      ready -= 1;
    }
    this.ready_from = ready;
    this._raw = messages;
    for (let idx = this.ready_from; idx < n; idx++) {
      this._prepared.set(idx, prepare(messages[idx]!));
    }
    this.view = _makeLazyView(messages, this._prepared);
  }

  body(index: number): MessageDict {
    const n = this._raw.length;
    const i = index < 0 ? index + n : index;
    const hit = this._prepared.get(i);
    if (hit !== undefined) {
      return hit;
    }
    const prepared = this.prepare(this._raw[i]!);
    this._prepared.set(i, prepared);
    return prepared;
  }

  full(): MessageDict[] {
    const out: MessageDict[] = [];
    for (let i = 0; i < this._raw.length; i++) {
      out.push(this.body(i));
    }
    return out;
  }

  tool_names(start: number, end: number): Record<string, string> {
    const n = this._raw.length;
    const needed = new Set<string>();
    for (let idx = Math.max(0, start); idx < Math.min(end, n); idx++) {
      const m = this.view[idx];
      const tcid = m?.["role"] === "tool" ? m["tool_call_id"] : null;
      if (typeof tcid === "string" && tcid) {
        needed.add(tcid);
      }
    }
    if (needed.size === 0) {
      return {};
    }
    const names: Record<string, string> = {};
    const scan = (hi_excl: number, lo_incl: number): void => {
      for (let idx = hi_excl - 1; idx >= lo_incl; idx--) {
        if (needed.size === 0) break;
        if (this.view[idx]?.["role"] !== "assistant") continue;
        const calls = this.body(idx)["tool_calls"];
        if (!Array.isArray(calls)) continue;
        const found: Record<string, string> = {};
        for (const call of calls) {
          if (!call || typeof call !== "object" || Array.isArray(call)) continue;
          const callObj = call as Record<string, unknown>;
          const fn = callObj["function"];
          const fnObj = fn && typeof fn === "object" && !Array.isArray(fn) ? (fn as Record<string, unknown>) : {};
          const tcid = callObj["id"];
          const name = fnObj["name"];
          if (typeof tcid === "string" && typeof name === "string") {
            found[tcid] = name;
          }
        }
        for (const [tcid, name] of Object.entries(found)) {
          if (needed.has(tcid)) {
            names[tcid] = name;
            needed.delete(tcid);
          }
        }
      }
    };

    scan(n, this.ready_from);
    if (needed.size > 0 && this.ready_from > 0) {
      const resolver = (
        this._raw as { resolve_tool_names?: (ids: Set<string>, opts: { max_index: number }) => Record<string, string> }
      ).resolve_tool_names;
      if (typeof resolver === "function") {
        const resolved = resolver.call(this._raw, new Set(needed), { max_index: this.ready_from });
        for (const [tcid, name] of Object.entries(resolved)) {
          if (needed.has(tcid)) {
            names[tcid] = name;
            needed.delete(tcid);
          }
        }
      } else {
        scan(this.ready_from, 0);
      }
    }
    return names;
  }

  reinject_item(config: ProjectionConfig, index: number): [number, string, string] | null {
    const tool = this.body(index);
    if (tool["role"] !== "tool") return null;
    const tcid = tool["tool_call_id"];
    let parent: MessageDict | null = null;
    if (typeof tcid === "string" && tcid) {
      const finder = (
        this._raw as { find_tool_call_message?: (id: string, opts: { before_index: number }) => MessageDict | null }
      ).find_tool_call_message;
      if (typeof finder === "function") {
        const raw_parent = finder.call(this._raw, tcid, { before_index: index });
        if (raw_parent !== null && raw_parent !== undefined) {
          parent = this.prepare(raw_parent);
        }
      } else {
        for (let j = index - 1; j >= 0; j--) {
          if (this.view[j]?.["role"] !== "assistant") continue;
          const calls = this.body(j)["tool_calls"];
          if (
            Array.isArray(calls) &&
            calls.some((c) => c && typeof c === "object" && (c as Record<string, unknown>)["id"] === tcid)
          ) {
            parent = this.body(j);
            break;
          }
        }
      }
    }
    const window = parent !== null ? [parent, tool] : [tool];
    const item = gather_recent_tool_results_for_reinject(config, window, window.length, {
      k: 1,
      budget_chars: 2 ** 31 - 1,
    });
    if (item.length === 0 || item[0]![0] !== window.length - 1) return null;
    return [index, item[0]![1], item[0]![2]];
  }
}

function _expand(
  config: FrozenConfig,
  messages: ReadonlyArray<MessageDict>,
  start: number,
  end: number,
  boundary: number,
  fmt: FormatMetadata,
  options?: { summary_input?: boolean; hard_max_chars?: number; injection_chars?: number; lazy?: _LazyHistory | null },
): MessageDict[] {
  const cfg = options?.summary_input
    ? new FrozenConfig({
        cjk_chars_per_token: config.cjk_chars_per_token,
        latin_chars_per_token: config.latin_chars_per_token,
        image_tokens: config.image_tokens,
        safety_margin: config.safety_margin,
        global_calibration: config.global_calibration,
        tool_soft_trim_enabled: config.tool_soft_trim_enabled,
        tool_soft_trim_max_chars: config.tool_soft_trim_max_chars,
        tool_soft_trim_head_chars: config.tool_soft_trim_head_chars,
        tool_soft_trim_tail_chars: config.tool_soft_trim_tail_chars,
        tool_soft_trim_exempt_names: config.tool_soft_trim_exempt_names,
        proj_recency_grading_enabled: config.proj_recency_grading_enabled,
        proj_recent_tool_full_count: config.proj_recent_tool_full_count,
        proj_recent_tool_full_max_chars: config.proj_recent_tool_full_max_chars,
        proj_tool_stub_after_count: config.proj_tool_stub_after_count,
        proj_tool_stub_min_chars: config.proj_tool_stub_min_chars,
        proj_recent_image_keep: config.proj_recent_image_keep,
        user_msg_soft_trim_enabled: false,
        user_msg_soft_trim_max_chars: config.user_msg_soft_trim_max_chars,
        user_latest_msg_min_chars: config.user_latest_msg_min_chars,
        user_msg_soft_trim_exempt_meta: config.user_msg_soft_trim_exempt_meta,
        user_soft_trim_exempt_field: config.user_soft_trim_exempt_field,
        user_soft_trim_exempt_predicate: config.user_soft_trim_exempt_predicate,
        toolcall_args_soft_trim_enabled: false,
        toolcall_args_soft_trim_max_chars: config.toolcall_args_soft_trim_max_chars,
        sanitize_tool_content: config.sanitize_tool_content,
        sanitize_tool_text: config.sanitize_tool_text,
        tiers_by_identity: config.tiers_by_identity,
      })
    : config;
  const lazy = options?.lazy ?? null;
  let names: Record<string, string> | null = null;
  let src = messages;
  if (lazy !== null) {
    if (start < lazy.ready_from) {
      throw new ProjectionFailure("projection_window_not_prepared");
    }
    src = lazy.view;
    names = lazy.tool_names(start, end);
  }
  const tiers = cfg.compute_tool_tiers(src, { start, end });
  const ov = cfg.latest_user_regime_b_override(src, start, end, fmt, {
    tool_tiers: tiers,
    inj_chars: options?.injection_chars ?? 0,
    overhead_chars: 0,
    hard_max_chars: options?.hard_max_chars ?? 0,
  });
  const overrides = ov ? new Map([[ov[0], ov[1]]]) : null;
  const split = Math.min(end, Math.max(start, boundary));
  let old = cfg.expand_canonical_to_llm_messages(src, {
    start_idx: start,
    end_idx: split,
    format_metadata: fmt,
    tool_tiers: tiers,
    user_trim_overrides: overrides,
    tool_call_names: names,
  });
  old = ProjectionConfig.prototype.apply_image_recency_policy.call(cfg, old);
  const newer = cfg.expand_canonical_to_llm_messages(src, {
    start_idx: split,
    end_idx: end,
    format_metadata: fmt,
    tool_tiers: tiers,
    user_trim_overrides: overrides,
    tool_call_names: names,
  });
  for (const message of newer) {
    old.push(...ProjectionConfig.prototype.apply_image_recency_policy.call(cfg, [message]));
  }
  return old;
}

function _reinject_item_direct(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  index: number,
): [number, string, string] | null {
  const tool = messages[index];
  if (!tool || tool["role"] !== "tool") return null;
  const tcid = tool["tool_call_id"];
  let parent: MessageDict | null = null;
  if (typeof tcid === "string" && tcid) {
    for (let j = index - 1; j >= 0; j--) {
      const m = messages[j];
      if (!m || m["role"] !== "assistant") continue;
      const calls = m["tool_calls"];
      if (
        Array.isArray(calls) &&
        calls.some((c) => c && typeof c === "object" && (c as Record<string, unknown>)["id"] === tcid)
      ) {
        parent = m;
        break;
      }
    }
  }
  const window = parent !== null ? [parent, tool] : [tool];
  const item = gather_recent_tool_results_for_reinject(config, window, window.length, {
    k: 1,
    budget_chars: 2 ** 31 - 1,
  });
  if (item.length === 0 || item[0]![0] !== window.length - 1) return null;
  return [index, item[0]![1], item[0]![2]];
}

function _project_internal(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  state: Record<string, unknown>,
  options: {
    format_metadata: FormatMetadata;
    fixed_overhead_tokens?: number;
    check_history?: boolean;
    prefix_messages?: PrefixSource;
    lazy?: _LazyHistory | null;
    prefix_verified?: boolean;
  },
): StableProjection {
  const start = Math.trunc(Number(state["tail_start"]));
  const field = identity_field_of(state);
  const lazy = options.lazy ?? null;
  // Content digests (v1/v2) cover bodies across the boundary (including messages[tail_start - 1]):
  // prepare everything upfront, matching Python `stable_compaction._project`.
  const prepared = lazy ? (field !== null ? lazy.view : lazy.full()) : messages;
  const doCheck = options.check_history ?? true;
  if (doCheck) {
    const prefix_source: PrefixSource =
      options.prefix_messages !== undefined && options.prefix_messages !== null
        ? options.prefix_messages
        : null;
    validate_history(state, prepared, {
      prefix_messages: prefix_source,
      prefix_verified: options.prefix_verified,
    });
  }
  const cfg = frozen_config(config, state);
  if ((active ? active.id : null) !== state["active_summary_id"]) {
    throw new ProjectionFailure("torn_context_generation");
  }
  if (start < 0 || start > prepared.length || adjust_tail_start_for_tool_protocol(prepared, start) !== start) {
    throw new ProjectionFailure("invalid_context_tail_boundary");
  }
  const summary = active ? SUMMARY_SYSTEM_TAG + active.summary_text.trim() : "";
  const prefix: MessageDict[] = active ? [{ role: "system", content: summary }] : [];
  const retained = new Set<string>();
  for (let i = start; i < prepared.length; i++) {
    if (prepared[i]?.["role"] === "tool") {
      retained.add(String(prepared[i]?.["tool_call_id"]));
    }
  }
  const picks: Array<[number, string, string]> = [];
  for (const index of (state["reinject_indices"] as number[]) ?? []) {
    if (index >= start || retained.has(String(prepared[index]?.["tool_call_id"]))) continue;
    const item = lazy
      ? lazy.reinject_item(cfg, index)
      : _reinject_item_direct(cfg, prepared, index);
    if (item !== null) picks.push(item);
  }
  const reinject = format_reinject_system_content(picks) ?? "";
  if (reinject) {
    prefix.push({ role: "system", content: reinject });
  }
  const compParams = ((state["parameters"] as Record<string, unknown>)["compaction"] ?? {}) as Record<string, unknown>;
  const tail = _expand(
    cfg,
    prepared,
    start,
    prepared.length,
    Math.trunc(Number(state["boundary_count"])),
    options.format_metadata,
    {
      hard_max_chars: Math.trunc(Number(compParams["verbatim_hard_max_chars"] ?? 0)),
      injection_chars: summary.length + reinject.length,
      lazy,
    },
  );
  const wire = [...prefix, ...tail];
  let tail_tokens = 0;
  let tail_chars = 0;
  for (const msg of tail) {
    tail_tokens += _projected_message_weight(cfg, msg, "token");
    tail_chars += _projected_message_weight(cfg, msg, "char");
  }
  return new StableProjection({
    messages: wire,
    tail_start: start,
    tail_tokens,
    tail_chars,
    summary_tokens: cfg.estimate_tokens(summary),
    summary_chars: summary.length,
    reinject_tokens: cfg.estimate_tokens(reinject),
    reinject_chars: reinject.length,
    total_tokens: Math.max(0, options.fixed_overhead_tokens ?? 0) + _projection_wire_tokens(cfg, wire),
    policy_trace: trace(state),
  });
}

export function project(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  state: Record<string, unknown>,
  options: {
    format_metadata: FormatMetadata;
    fixed_overhead_tokens?: number;
    check_history?: boolean;
    prefix_messages?: PrefixSource;
    prepare_message?: PrepareMessage | null;
    prefix_verified?: boolean;
  },
): StableProjection {
  const start = Math.trunc(Number(state["tail_start"]));
  const lazy = options.prepare_message
    ? new _LazyHistory(messages, start, options.prepare_message)
    : null;
  return _project_internal(config, messages, active, state, {
    ...options,
    lazy,
  });
}

export function projection_budget(projection: ContextProjection): Record<string, number> {
  return {
    total_tokens: projection.total_tokens,
    tail_content_tokens: projection.tail_tokens,
    summary_content_tokens: projection.summary_tokens,
    restored_tool_content_tokens: projection.reinject_tokens,
  };
}

export function summary_reserve_tokens(config: ProjectionConfig, policy: CompactionPolicy): number {
  const framing = _projection_wire_tokens(config, [{ role: "system", content: SUMMARY_SYSTEM_TAG }]);
  return framing + Math.max(0, Math.trunc(policy.max_output_tokens));
}

export class BoundaryChoice {
  boundary: number;
  start: number;
  estimated_tokens: number;
  start_tokens: number;
  reserve_tokens: number;
  selection: string;

  constructor(
    boundary: number,
    start: number,
    estimated_tokens: number,
    start_tokens: number,
    reserve_tokens: number,
    selection: string,
  ) {
    this.boundary = boundary;
    this.start = start;
    this.estimated_tokens = estimated_tokens;
    this.start_tokens = start_tokens;
    this.reserve_tokens = reserve_tokens;
    this.selection = selection;
  }
}

function _choose_recent_boundary_internal(
  config: ProjectionConfig,
  policy: CompactionPolicy,
  messages: ReadonlyArray<MessageDict>,
  previous_end: number,
  options: {
    target_tokens: number;
    fixed_overhead_tokens: number;
    format_metadata: FormatMetadata;
    fold_to_start?: boolean;
    lazy?: _LazyHistory | null;
  },
): BoundaryChoice {
  const lazy = options.lazy ?? null;
  if (lazy !== null && previous_end < lazy.ready_from) {
    throw new ProjectionFailure("projection_window_not_prepared");
  }
  const msgs = lazy ? lazy.view : messages;
  const count = msgs.length;
  const recent = Math.max(0, Math.trunc(policy.reserved_tail_messages));
  if (count - recent <= previous_end) {
    throw new ProjectionFailure("irreducible_tail_floor");
  }
  const latest_start = count - recent;
  const start = adjust_tail_start_for_tool_protocol(msgs, latest_start);
  let hasOrphan = false;
  for (let index = Math.max(1, start); index < count; index++) {
    if (msgs[index]?.["role"] === "tool" && adjust_tail_start_for_tool_protocol(msgs, index) > index) {
      hasOrphan = true;
      break;
    }
  }
  if (start > latest_start || hasOrphan) {
    throw new ProjectionFailure("recent_tail_contains_orphan_tool_result");
  }
  if (start <= previous_end) {
    throw new ProjectionFailure("irreducible_tail_floor");
  }
  const computedTiers = config.compute_tool_tiers(msgs, { start: previous_end });
  const tiersObj: Record<string, string> = {};
  for (const [i, tier] of computedTiers.entries()) {
    tiersObj[tool_identity(i, msgs[i]!)] = tier;
  }
  const aged = new FrozenConfig({
    cjk_chars_per_token: config.cjk_chars_per_token,
    latin_chars_per_token: config.latin_chars_per_token,
    image_tokens: config.image_tokens,
    safety_margin: config.safety_margin,
    global_calibration: config.global_calibration,
    tool_soft_trim_enabled: config.tool_soft_trim_enabled,
    tool_soft_trim_max_chars: config.tool_soft_trim_max_chars,
    tool_soft_trim_head_chars: config.tool_soft_trim_head_chars,
    tool_soft_trim_tail_chars: config.tool_soft_trim_tail_chars,
    tool_soft_trim_exempt_names: config.tool_soft_trim_exempt_names,
    proj_recency_grading_enabled: config.proj_recency_grading_enabled,
    proj_recent_tool_full_count: config.proj_recent_tool_full_count,
    proj_recent_tool_full_max_chars: config.proj_recent_tool_full_max_chars,
    proj_tool_stub_after_count: config.proj_tool_stub_after_count,
    proj_tool_stub_min_chars: config.proj_tool_stub_min_chars,
    proj_recent_image_keep: config.proj_recent_image_keep,
    user_msg_soft_trim_enabled: config.user_msg_soft_trim_enabled,
    user_msg_soft_trim_max_chars: config.user_msg_soft_trim_max_chars,
    user_latest_msg_min_chars: config.user_latest_msg_min_chars,
    user_msg_soft_trim_exempt_meta: config.user_msg_soft_trim_exempt_meta,
    user_soft_trim_exempt_field: config.user_soft_trim_exempt_field,
    user_soft_trim_exempt_predicate: config.user_soft_trim_exempt_predicate,
    toolcall_args_soft_trim_enabled: config.toolcall_args_soft_trim_enabled,
    toolcall_args_soft_trim_max_chars: config.toolcall_args_soft_trim_max_chars,
    sanitize_tool_content: config.sanitize_tool_content,
    sanitize_tool_text: config.sanitize_tool_text,
    tiers_by_identity: tiersObj,
  });
  const reserve = summary_reserve_tokens(aged, policy);
  const base = Math.max(0, Math.trunc(options.fixed_overhead_tokens)) + reserve;

  const total = (boundary: number): number => {
    const tail = _expand(aged, msgs, boundary, count, count, options.format_metadata, {
      hard_max_chars: policy.verbatim_hard_max_chars,
      lazy,
    });
    return base + _projection_wire_tokens(aged, tail);
  };

  const start_tokens = total(start);
  if (options.fold_to_start) {
    return new BoundaryChoice(start, start, start_tokens, start_tokens, reserve, "forced_recent_boundary");
  }
  if (start_tokens >= options.target_tokens) {
    return new BoundaryChoice(start, start, start_tokens, start_tokens, reserve, "start_reaches_target");
  }
  let chosen = start;
  let chosen_tokens = start_tokens;
  let candidate = start - 1;
  while (candidate > previous_end) {
    const aligned = adjust_tail_start_for_tool_protocol(msgs, candidate);
    if (aligned <= previous_end || aligned > candidate) break;
    const candidate_tokens = total(aligned);
    if (candidate_tokens > options.target_tokens) {
      return new BoundaryChoice(chosen, start, chosen_tokens, start_tokens, reserve, "extended_within_target");
    }
    chosen = aligned;
    chosen_tokens = candidate_tokens;
    candidate = Math.min(aligned, candidate) - 1;
  }
  return new BoundaryChoice(chosen, start, chosen_tokens, start_tokens, reserve, "all_older_history_fits");
}

export function choose_recent_boundary(
  config: ProjectionConfig,
  policy: CompactionPolicy,
  messages: ReadonlyArray<MessageDict>,
  previous_end: number,
  options: {
    target_tokens: number;
    fixed_overhead_tokens: number;
    format_metadata: FormatMetadata;
    fold_to_start?: boolean;
    prepare_message?: PrepareMessage | null;
  },
): BoundaryChoice {
  const lazy = options.prepare_message
    ? new _LazyHistory(messages, previous_end, options.prepare_message)
    : null;
  return _choose_recent_boundary_internal(config, policy, messages, previous_end, {
    ...options,
    lazy,
  });
}

export function plan(
  config: ProjectionConfig,
  policy: CompactionPolicy,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  state: Record<string, unknown>,
  options: {
    format_metadata: FormatMetadata;
    window_usable: number;
    fixed_overhead_tokens: number;
    force?: boolean;
    send_safety_tokens?: number;
    prepare_message?: PrepareMessage | null;
    budget?: Record<string, unknown> | null;
    prefix_verified?: boolean;
  },
): Record<string, unknown> | null {
  const previous_end = active ? active.covers_exclusive_end : 0;
  const lazy = options.prepare_message
    ? new _LazyHistory(
        messages,
        Math.min(previous_end, Math.trunc(Number(state["tail_start"]))),
        options.prepare_message,
      )
    : null;
  const current = _project_internal(config, messages, active, state, {
    format_metadata: options.format_metadata,
    fixed_overhead_tokens: options.fixed_overhead_tokens,
    check_history: true,
    lazy,
    prefix_verified: options.prefix_verified,
  });
  const trigger = policy.thresholds(options.window_usable)[0];
  const target = policy.selection_target_tokens(options.window_usable);
  if (options.budget) {
    Object.assign(options.budget, {
      current: projection_budget(current),
      trigger_tokens: trigger,
      target_tokens: target,
      message_count: messages.length,
      previous_end,
      reserved_tail_messages: policy.reserved_tail_messages,
    });
  }
  if (!policy.enabled || (!options.force && current.total_tokens <= trigger)) {
    return null;
  }
  const choice = _choose_recent_boundary_internal(config, policy, messages, previous_end, {
    target_tokens: target,
    fixed_overhead_tokens: options.fixed_overhead_tokens,
    format_metadata: options.format_metadata,
    fold_to_start: Boolean(options.force && current.total_tokens <= trigger),
    lazy,
  });
  const recent_without_summary = choice.start_tokens - choice.reserve_tokens;
  if (options.budget) {
    Object.assign(options.budget, {
      selected_tail_start: choice.boundary,
      selection: choice.selection,
      recent_boundary: choice.start,
      summary_reserve_tokens: choice.reserve_tokens,
      selected_estimated_total_tokens: choice.estimated_tokens,
      recent_total_without_summary_tokens: recent_without_summary,
      selected_tail_wire_tokens:
        choice.estimated_tokens - choice.reserve_tokens - Math.max(0, options.fixed_overhead_tokens),
    });
  }
  const send_safety_tokens = options.send_safety_tokens ?? 0;
  if (send_safety_tokens > 0 && recent_without_summary > send_safety_tokens) {
    throw new ProjectionFailure("recent_tail_exceeds_send_safety");
  }
  return {
    prev_end: previous_end,
    prev_text: active ? active.summary_text : "",
    new_until: choice.boundary,
    target_tokens: target,
    trigger_tokens: trigger,
    minimum_tail_tokens: 0,
    current_tokens: current.total_tokens,
    estimated_tokens: choice.estimated_tokens,
    start_boundary: choice.start,
    summary_reserve_tokens: choice.reserve_tokens,
    selection: choice.selection,
  };
}

export function plan_exact_boundary(
  config: ProjectionConfig,
  policy: CompactionPolicy,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  _state: Record<string, unknown>,
  options: {
    format_metadata: FormatMetadata;
    window_usable: number;
    fixed_overhead_tokens: number;
    exact_tail_start: number;
    send_safety_tokens?: number;
    budget?: Record<string, unknown> | null;
  },
): Record<string, unknown> {
  if (!policy.enabled) throw new ProjectionFailure("disabled");
  const previous_end = active ? active.covers_exclusive_end : 0;
  const boundary = Math.trunc(options.exact_tail_start);
  if (options.budget) {
    Object.assign(options.budget, { exact_tail_start: boundary, message_count: messages.length, previous_end });
  }
  if (boundary < 0 || boundary > messages.length) throw new ProjectionFailure("extreme_run_boundary_stale");
  if (previous_end > boundary) throw new ProjectionFailure("extreme_boundary_before_active_summary");
  if (previous_end === boundary) throw new ProjectionFailure("extreme_already_at_boundary");
  if (adjust_tail_start_for_tool_protocol(messages, boundary) !== boundary) {
    throw new ProjectionFailure("extreme_boundary_splits_tool_pair");
  }
  const target = policy.selection_target_tokens(options.window_usable);
  const tiers = config.compute_tool_tiers(messages, { start: boundary });
  const tiersObj: Record<string, string> = {};
  for (const [i, tier] of tiers.entries()) tiersObj[tool_identity(i, messages[i]!)] = tier;
  const aged = new FrozenConfig({
    cjk_chars_per_token: config.cjk_chars_per_token,
    latin_chars_per_token: config.latin_chars_per_token,
    image_tokens: config.image_tokens,
    safety_margin: config.safety_margin,
    global_calibration: config.global_calibration,
    tool_soft_trim_enabled: config.tool_soft_trim_enabled,
    tool_soft_trim_max_chars: config.tool_soft_trim_max_chars,
    tool_soft_trim_head_chars: config.tool_soft_trim_head_chars,
    tool_soft_trim_tail_chars: config.tool_soft_trim_tail_chars,
    tool_soft_trim_exempt_names: config.tool_soft_trim_exempt_names,
    proj_recency_grading_enabled: config.proj_recency_grading_enabled,
    proj_recent_tool_full_count: config.proj_recent_tool_full_count,
    proj_recent_tool_full_max_chars: config.proj_recent_tool_full_max_chars,
    proj_tool_stub_after_count: config.proj_tool_stub_after_count,
    proj_tool_stub_min_chars: config.proj_tool_stub_min_chars,
    proj_recent_image_keep: config.proj_recent_image_keep,
    user_msg_soft_trim_enabled: config.user_msg_soft_trim_enabled,
    user_msg_soft_trim_max_chars: config.user_msg_soft_trim_max_chars,
    user_latest_msg_min_chars: config.user_latest_msg_min_chars,
    user_msg_soft_trim_exempt_meta: config.user_msg_soft_trim_exempt_meta,
    user_soft_trim_exempt_field: config.user_soft_trim_exempt_field,
    user_soft_trim_exempt_predicate: config.user_soft_trim_exempt_predicate,
    toolcall_args_soft_trim_enabled: config.toolcall_args_soft_trim_enabled,
    toolcall_args_soft_trim_max_chars: config.toolcall_args_soft_trim_max_chars,
    sanitize_tool_content: config.sanitize_tool_content,
    sanitize_tool_text: config.sanitize_tool_text,
    tiers_by_identity: tiersObj,
  });
  const tail = _expand(aged, messages, boundary, messages.length, messages.length, options.format_metadata, {
    hard_max_chars: policy.verbatim_hard_max_chars,
  });
  const tail_wire_tokens = _projection_wire_tokens(aged, tail);
  const total_without_summary = Math.max(0, options.fixed_overhead_tokens) + tail_wire_tokens;
  if (options.budget) {
    Object.assign(options.budget, {
      target_tokens: target,
      selected_tail_wire_tokens: tail_wire_tokens,
      selected_total_without_summary_tokens: total_without_summary,
    });
  }
  const send_safety_tokens = options.send_safety_tokens ?? 0;
  if (send_safety_tokens > 0 && total_without_summary > send_safety_tokens) {
    throw new ProjectionFailure("extreme_fixed_and_run_budget_unattainable");
  }
  return {
    prev_end: previous_end,
    prev_text: active ? active.summary_text : "",
    new_until: boundary,
    target_tokens: target,
    trigger_tokens: 0,
    minimum_tail_tokens: 0,
  };
}

export function summary_history(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  state: Record<string, unknown>,
  plan_: Record<string, unknown>,
  options: { format_metadata: FormatMetadata },
): MessageDict[] {
  const cfg = frozen_config(config, state);
  const wire = _expand(
    cfg,
    messages,
    Math.trunc(Number(plan_["prev_end"])),
    Math.trunc(Number(plan_["new_until"])),
    Math.trunc(Number(state["boundary_count"])),
    options.format_metadata,
    { summary_input: true },
  );
  return wire.map((msg) => {
    const [text, images] = content_text_and_image_count(msg["content"]);
    return images ? { ...msg, content: text, image_count: images } : { ...msg, content: text };
  });
}

export function summary_transcript_from_history(previous_summary: string, history: MessageDict[]): string {
  return JSON.stringify({ previous_summary, new_history: history });
}

export function summary_transcript(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  state: Record<string, unknown>,
  plan_: Record<string, unknown>,
  options: { format_metadata: FormatMetadata; max_chars?: number },
): string {
  const history = summary_history(config, messages, state, plan_, { format_metadata: options.format_metadata });
  return summary_transcript_from_history(String(plan_["prev_text"] ?? ""), history);
}

function _summary_split_index(history: ReadonlyArray<MessageDict>): number | null {
  if (history.length < 2) return null;
  const weights = history.map((msg) => Math.max(1, JSON.stringify(msg).length));
  const total = weights.reduce((a, b) => a + b, 0);
  let prefix = 0;
  const candidates: Array<[number, number]> = [];

  const call_ids = (msg: MessageDict): Set<string> => {
    const ids = new Set<string>();
    const raw_calls = msg["tool_calls"];
    if (!Array.isArray(raw_calls)) return ids;
    for (const rc of raw_calls) {
      if (rc && typeof rc === "object" && (rc as Record<string, unknown>)["id"]) {
        ids.add(String((rc as Record<string, unknown>)["id"]));
      }
    }
    return ids;
  };

  const right_result_counts = new Map<string, number>();
  for (const m of history) {
    if (m["role"] === "tool" && m["tool_call_id"]) {
      const id = String(m["tool_call_id"]);
      right_result_counts.set(id, (right_result_counts.get(id) ?? 0) + 1);
    }
  }
  const crossing_ids = new Set<string>();
  for (let index = 1; index < history.length; index++) {
    prefix += weights[index - 1]!;
    const moved = history[index - 1]!;
    for (const id of call_ids(moved)) {
      if ((right_result_counts.get(id) ?? 0) > 0) crossing_ids.add(id);
    }
    if (moved["role"] === "tool" && moved["tool_call_id"]) {
      const id = String(moved["tool_call_id"]);
      const nextCount = (right_result_counts.get(id) ?? 0) - 1;
      right_result_counts.set(id, nextCount);
      if (nextCount <= 0) crossing_ids.delete(id);
    }
    if (history[index]?.["role"] === "tool") continue;
    if (crossing_ids.size > 0) continue;
    candidates.push([Math.abs(total - 2 * prefix), index]);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  return candidates[0]![1];
}

export function fold_summary_on_context_overflow(
  previous_summary: string,
  history: MessageDict[],
  summarize: (previous: string, segment: MessageDict[]) => string,
  is_context_overflow: (exc: unknown) => boolean,
  options?: {
    telemetry?: SummaryFoldTelemetry | null;
    max_depth?: number;
    max_calls?: number;
    diagnostics?: Record<string, unknown> | null;
  },
): string {
  const max_depth = options?.max_depth ?? 12;
  const max_calls = options?.max_calls ?? 64;
  if (max_depth < 1 || max_calls < 1) {
    throw new RangeError("summary split limits must be positive");
  }
  const stats = options?.telemetry ?? new SummaryFoldTelemetry();
  const diagnostics = options?.diagnostics ?? null;

  const run = (previous: string, segment: MessageDict[], depth: number): string => {
    if (diagnostics) {
      Object.assign(diagnostics, {
        max_split_depth: max_depth,
        max_model_calls: max_calls,
        attempted_depth: depth,
        segment_messages: segment.length,
      });
    }
    if (depth > max_depth) throw new ProjectionFailure("summary_split_depth_exceeded");
    if (stats.model_calls >= max_calls) throw new ProjectionFailure("summary_split_call_budget_exceeded");
    stats.model_calls += 1;
    if (depth > 0) stats.segmented_calls += 1;
    stats.max_depth = Math.max(stats.max_depth, depth);

    let overflow_error: unknown = null;
    let succeeded = false;
    let clean = "";
    try {
      const result = summarize(previous, segment);
      clean = String(result ?? "").trim();
      succeeded = true;
    } catch (exc) {
      if (!is_context_overflow(exc)) throw exc;
      overflow_error = exc;
      if (depth === 0) stats.initial_overflow = true;
    }
    if (succeeded) {
      if (!clean) {
        if (diagnostics) Object.assign(diagnostics, { summary_chars: clean.length, minimum_chars: 1 });
        throw new ProjectionFailure("empty_summary_segment");
      }
      return clean;
    }
    const boundary = _summary_split_index(segment);
    if (boundary === null) {
      throw new ProjectionFailure("summary_segment_indivisible", { cause: overflow_error });
    }
    if (depth >= max_depth) {
      throw new ProjectionFailure("summary_split_depth_exceeded", { cause: overflow_error });
    }
    stats.split_events += 1;
    const earlier = run(previous, segment.slice(0, boundary), depth + 1);
    return run(earlier, segment.slice(boundary), depth + 1);
  };

  return run(previous_summary, history, 0);
}

export function next_generation(
  config: ProjectionConfig,
  policy: CompactionPolicy,
  messages: ReadonlyArray<MessageDict>,
  previous: Record<string, unknown>,
  record: CompactionRecord,
  options: {
    format_metadata: FormatMetadata;
    target_tokens: number;
    fixed_overhead_tokens: number;
    minimum_tail_tokens?: number;
    reason?: string;
    send_safety_tokens?: number;
    baseline_tokens?: number | null;
    prefix_messages?: PrefixSource;
    budget?: Record<string, unknown> | null;
    prefix_verified?: boolean;
  },
): Record<string, unknown> {
  const start = adjust_tail_start_for_tool_protocol(messages, record.covers_exclusive_end);
  if (start !== record.covers_exclusive_end) {
    throw new ProjectionFailure("summary_splits_tool_pair");
  }
  const params = parameters(config, policy);
  const tiers = config.compute_tool_tiers(messages, { start });
  const previous_start = Math.trunc(Number(previous["tail_start"]));
  const field = identity_field_of(previous);
  const can_extend_prefix =
    VERIFIED_DIGEST_VERSIONS.includes(Number(previous["history_digest_version"])) && previous_start <= start;
  _require_identities(messages, start, field, options.prefix_verified && can_extend_prefix ? previous_start : 0);
  let prefix: string;
  if (can_extend_prefix) {
    prefix = chain_digest(messages, previous_start, start, {
      seed: String(previous["prefix_history_sha256"]),
      identity_field: field,
    });
  } else if (field !== null) {
    prefix = chain_digests_at(messages, [start], { identity_field: field }).get(start)!;
  } else {
    prefix = chain_digests_at(_full(messages, options.prefix_messages), [start]).get(start)!;
  }
  const checkpoints = [
    ..._checkpoints(previous).filter((cp) => Math.trunc(Number(cp["covers_exclusive_end"])) < start),
    _checkpoint(record, prefix),
  ].slice(-SUMMARY_CHECKPOINT_LIMIT);

  const tool_tiers: Record<string, string> = {};
  for (const [i, tier] of tiers.entries()) {
    if (i >= start) tool_tiers[tool_identity(i, messages[i]!)] = tier;
  }
  const state: Record<string, unknown> = {
    ...previous,
    generation: Math.trunc(Number(previous["generation"])) + 1,
    projection_id: _uuidHex(),
    reason: options.reason ?? "context_threshold",
    parameters: params,
    parameters_sha256: digest(params),
    active_summary_id: record.id,
    tail_start: start,
    ..._boundary_fields(messages, start, prefix, field),
    summary_checkpoints: checkpoints,
    tool_tiers,
    target_tokens: options.target_tokens,
    reinject_indices: [],
  };

  const picks = gather_recent_tool_results_for_reinject(config, messages, start, {
    k: policy.reinject_tool_results_count,
    budget_chars: policy.reinject_budget_chars,
  });
  const seen = new Set<string>();
  for (let i = start; i < messages.length; i++) {
    if (messages[i]?.["role"] === "tool") seen.add(String(messages[i]?.["tool_call_id"]));
  }
  const selected: number[] = [];
  for (let idx = picks.length - 1; idx >= 0; idx--) {
    const msgIdx = picks[idx]![0];
    const identity = String(messages[msgIdx]?.["tool_call_id"]);
    if (!seen.has(identity)) {
      selected.push(msgIdx);
      seen.add(identity);
    }
  }
  selected.sort((a, b) => a - b);
  state["reinject_indices"] = selected;

  const minimum_tail_tokens = options.minimum_tail_tokens ?? 0;
  const send_safety_tokens = options.send_safety_tokens ?? 0;
  const baseline_tokens = options.baseline_tokens ?? null;

  while (true) {
    const result = project(config, messages, record, state, {
      format_metadata: options.format_metadata,
      fixed_overhead_tokens: options.fixed_overhead_tokens,
      check_history: false,
    });
    const reinjectList = state["reinject_indices"] as number[];
    if (options.budget) {
      Object.assign(options.budget, {
        candidate: projection_budget(result),
        minimum_tail_tokens,
        retained_restorations: reinjectList.length,
      });
    }
    if (result.tail_tokens < minimum_tail_tokens) {
      throw new ProjectionFailure("post_compaction_tail_floor_unattainable");
    }
    const within_safety = send_safety_tokens <= 0 || result.total_tokens <= send_safety_tokens;
    const reduced = baseline_tokens === null || result.total_tokens < baseline_tokens;
    const meets_target = result.total_tokens <= options.target_tokens;
    if (within_safety && reduced && (meets_target || (send_safety_tokens > 0 && reinjectList.length === 0))) {
      state["committed_tokens"] = result.total_tokens;
      if (meets_target) {
        delete state["target_missed"];
      } else {
        state["target_missed"] = true;
      }
      return state;
    }
    if (reinjectList.length === 0) {
      if (!within_safety) throw new ProjectionFailure("post_compaction_send_safety_exceeded");
      if (!reduced) throw new ProjectionFailure("post_compaction_no_reduction");
      throw new ProjectionFailure("post_compaction_target_unattainable");
    }
    reinjectList.shift();
  }
}
