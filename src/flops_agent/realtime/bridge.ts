/**
 * Session-aware realtime call bridge: history seeding, out-of-order ASR
 * reconciliation, atomic tool-call pairing, interruption handling, and a single
 * wakeable product write-back channel.
 *
 * 1:1 native TypeScript mirror of Python `flops_agent/realtime/bridge.py`.
 */
import crypto from "node:crypto";
import type { ProjectionConfig } from "../engine/compaction.js";
import type { ToolCall, ToolOutcome } from "../entities/contracts.js";
import type { CompactionRecord } from "../seams/compaction_store.js";
import type { ToolExecutor } from "../seams/executor.js";
import type { ToolContext } from "../tools/registry.js";
import { result_to_content } from "../tools/schema.js";
import {
  RealtimeClient,
  RealtimeError,
  RealtimeSession,
  RealtimeSessionClosedError,
  RealtimeSessionStateError,
  RealtimeUnsupportedOperationError,
} from "./client.js";
import {
  AudioFormat,
  InterruptionPolicy,
  RealtimeSessionConfig,
} from "./config.js";
import {
  AssistantAudioDelta,
  AssistantAudioDone,
  AssistantTextDelta,
  AssistantTextDone,
  AssistantTranscriptDelta,
  AssistantTranscriptDone,
  ConversationItemTruncated,
  HistorySeedApplied,
  InputAudioCommitted,
  ProviderRawOutput,
  type RealtimeCloseReason,
  RealtimeErrorEvent,
  type RealtimeOutputEvent,
  RealtimeSessionEnded,
  RealtimeToolCallRequested,
  RealtimeToolResultRecorded,
  ResponseDone,
  ResponseInterrupted,
  ResponseStarted,
  SessionWriteBackEvent,
  UserSpeechStarted,
  UserTranscriptDelta,
  UserTranscriptDone,
  UserTranscriptFailed,
} from "./events.js";
import {
  HistoryReplayReport,
  RealtimeHistorySeed,
  type WriteBackFidelity,
  build_realtime_history_seed,
  make_assistant_tool_calls_message,
  make_assistant_transcript_message,
  make_realtime_external_id,
  make_tool_result_message,
  make_user_audio_placeholder_message,
  make_user_transcript_message,
  tool_call_from_realtime,
} from "./history.js";

export class UnknownToolCallError extends RealtimeError {
  override name: string = "UnknownToolCallError";
}

export class DuplicateToolResultError extends RealtimeError {
  override name: string = "DuplicateToolResultError";
}

export class ToolResultDeliveryAmbiguousError extends RealtimeError {
  override name: string = "ToolResultDeliveryAmbiguousError";
}

export interface PendingToolCallOptions {
  call_id: string;
  name: string;
  arguments: string;
  response_id?: string | null;
  item_id?: string | null;
  causal_index?: number;
  batch_key?: string;
  delivery_uncertain?: boolean;
}

export class PendingToolCall {
  call_id: string;
  name: string;
  arguments: string;
  response_id: string | null;
  item_id: string | null;
  causal_index: number;
  batch_key: string;
  delivery_uncertain: boolean;

  constructor(opts: PendingToolCallOptions) {
    this.call_id = opts.call_id;
    this.name = opts.name;
    this.arguments = opts.arguments;
    this.response_id = opts.response_id ?? null;
    this.item_id = opts.item_id ?? null;
    this.causal_index = opts.causal_index ?? 0;
    this.batch_key = opts.batch_key ?? "";
    this.delivery_uncertain = opts.delivery_uncertain ?? false;
  }
}

export interface RealtimeCallSummaryOptions {
  call_id: string;
  session_id: string;
  provider: string;
  model: string;
  close_reason: RealtimeCloseReason;
  history_replay_report: HistoryReplayReport | null;
  write_back_count: number;
  tool_calls_completed: number;
  tool_calls_aborted: number;
  interruptions: number;
  tool_calls_uncertain?: number;
  final_write_backs?: ReadonlyArray<SessionWriteBackEvent>;
}

export class RealtimeCallSummary {
  readonly call_id: string;
  readonly session_id: string;
  readonly provider: string;
  readonly model: string;
  readonly close_reason: RealtimeCloseReason;
  readonly history_replay_report: HistoryReplayReport | null;
  readonly write_back_count: number;
  readonly tool_calls_completed: number;
  readonly tool_calls_aborted: number;
  readonly interruptions: number;
  readonly tool_calls_uncertain: number;
  readonly final_write_backs: readonly SessionWriteBackEvent[];

  constructor(opts: RealtimeCallSummaryOptions) {
    this.call_id = opts.call_id;
    this.session_id = opts.session_id;
    this.provider = opts.provider;
    this.model = opts.model;
    this.close_reason = opts.close_reason;
    this.history_replay_report = opts.history_replay_report;
    this.write_back_count = opts.write_back_count;
    this.tool_calls_completed = opts.tool_calls_completed;
    this.tool_calls_aborted = opts.tool_calls_aborted;
    this.interruptions = opts.interruptions;
    this.tool_calls_uncertain = opts.tool_calls_uncertain ?? 0;
    this.final_write_backs = Object.freeze([...(opts.final_write_backs ?? [])]);
    Object.freeze(this);
  }
}

interface _AssistantTurnBuffer {
  item_id: string | null;
  response_id: string | null;
  causal_index: number;
  modality: "audio" | "text";
  content_index: number;
  chunks: string[];
  finalized: boolean;
  emitted_external_id: string | null;
  interrupted: boolean;
  client_aligned: boolean;
  heard_audio_end_ms: number | null;
  has_audio: boolean;
}

function _bufText(buf: _AssistantTurnBuffer): string {
  return buf.chunks.join("");
}

interface _UserItemState {
  item_id: string;
  previous_item_id: string | null;
  causal_index: number;
  anchored: boolean;
  partial_chunks: string[];
  completed_transcript: string | null;
  failed: boolean;
  finalized_on_end: boolean;
}

interface _ToolBatch {
  batch_key: string;
  response_id: string | null;
  causal_index: number;
  calls: PendingToolCall[];
  results: Map<string, Record<string, unknown>>;
  sealed: boolean;
  flushed: boolean;
}

function _batchAllAnswered(batch: _ToolBatch): boolean {
  return batch.calls.length > 0 && batch.calls.every((c) => batch.results.has(c.call_id));
}

class _WakeSignal {
  private _set = false;
  private _resolvers = new Set<() => void>();

  set(): void {
    this._set = true;
    if (this._resolvers.size > 0) {
      const list = Array.from(this._resolvers);
      this._resolvers.clear();
      for (const resolve of list) {
        resolve();
      }
    }
  }

  clear(): void {
    this._set = false;
  }

  get waiter_count(): number {
    return this._resolvers.size;
  }

  waitCancellable(): { promise: Promise<void>; cancel: () => void } {
    if (this._set) {
      return { promise: Promise.resolve(), cancel: () => {} };
    }
    let resolver: (() => void) | null = null;
    const promise = new Promise<void>((resolve) => {
      resolver = resolve;
      this._resolvers.add(resolve);
    });
    const cancel = () => {
      if (resolver !== null) {
        this._resolvers.delete(resolver);
        resolver = null;
      }
    };
    return { promise, cancel };
  }
}

function _uuidHex12(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function _uuidHex10(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 10);
}

export interface RealtimeSessionBridgeOptions {
  client: RealtimeClient;
  session_id: string;
  config?: RealtimeSessionConfig | null;
  interruption_policy?: InterruptionPolicy | null;
  call_id?: string | null;
}

export interface BridgeStartOptions {
  history_messages?: ReadonlyArray<Record<string, unknown>>;
  summary?: string | null;
  compaction?: CompactionRecord | null;
  history_seed?: RealtimeHistorySeed | null;
  recent_message_limit?: number | null;
  max_history_chars?: number;
  projection_config?: ProjectionConfig | null;
  include_tool_history?: boolean;
  include_inline_images?: boolean;
  extra_headers?: Readonly<Record<string, string>> | null;
}

export class RealtimeSessionBridge implements AsyncIterable<RealtimeOutputEvent> {
  private readonly _client: RealtimeClient;
  private readonly _session_id: string;
  private readonly _config: RealtimeSessionConfig;
  private readonly _policy: InterruptionPolicy;
  private readonly _call_id: string;

  private _session: RealtimeSession | null = null;
  private _history_report: HistoryReplayReport | null = null;
  private _seeded_call_ids = new Set<string>();

  private _causal_seq = 0;
  private _wb_seq = 0;
  private _user_items = new Map<string, _UserItemState>();
  // Keyed by `${base_key}\0${modality}\0${content_index}`
  private _assistant_turns = new Map<string, _AssistantTurnBuffer>();
  private _assistant_by_item_id = new Map<string, _AssistantTurnBuffer>();
  private _active_anon_keys = new Map<string, string>();

  private _active_response_id: string | null = null;
  private _current_response_assistant_item_id: string | null = null;
  private _current_response_assistant_key: string | null = null;
  private _last_completed_audio_item_id: string | null = null;
  private _cancelled_response_ids = new Set<string>();
  private _response_terminal_status = new Map<string, string>();

  private _seen_live_call_ids = new Set<string>();
  private _pending_tools = new Map<string, PendingToolCall>();
  private _in_flight_tool_ids = new Set<string>();
  private _completed_tool_ids = new Set<string>();
  private _aborted_tool_ids = new Set<string>();
  private _tool_batches = new Map<string, _ToolBatch>();

  private _auto_respond_state: "idle" | "awaiting_response_done" = "idle";
  private _auto_respond_target_resp_id: string | null = null;

  private _side_queue: RealtimeOutputEvent[] = [];
  private _side_wake: _WakeSignal | null = null;
  private _events_consumer_active = false;
  private _saved_session_iter: AsyncIterator<RealtimeOutputEvent> | null = null;
  private _saved_next_box: {
    settled: boolean;
    res?: IteratorResult<RealtimeOutputEvent>;
    err?: unknown;
    hasErr?: boolean;
  } | null = null;
  private _yielded_wb_keys = new Set<string>();
  private _all_emitted_wb_keys = new Set<string>();

  private _write_back_count = 0;
  private _tool_calls_completed = 0;
  private _tool_calls_aborted = 0;
  private _tool_calls_uncertain = 0;
  private _interruptions = 0;
  private _closing_or_ended = false;
  private _ended = false;

  constructor(opts: RealtimeSessionBridgeOptions) {
    this._client = opts.client;
    this._session_id = opts.session_id;
    this._config = opts.config ?? new RealtimeSessionConfig();
    this._policy = opts.interruption_policy ?? new InterruptionPolicy();
    this._call_id = opts.call_id ?? `rtcall_${_uuidHex12()}`;
  }

  get call_id(): string {
    return this._call_id;
  }

  get session_id(): string {
    return this._session_id;
  }

  get session(): RealtimeSession | null {
    return this._session;
  }

  get history_report(): HistoryReplayReport | null {
    return this._history_report;
  }

  get pending_tool_calls(): Record<string, PendingToolCall> {
    const out: Record<string, PendingToolCall> = {};
    for (const [k, v] of this._pending_tools.entries()) {
      out[k] = v;
    }
    return out;
  }

  private _next_causal_index(): number {
    const idx = this._causal_seq;
    this._causal_seq += 1;
    return idx;
  }

  private _next_idempotency_key(tag: string): string {
    const seq = this._wb_seq;
    this._wb_seq += 1;
    return `${this._call_id}:${tag}:${seq}`;
  }

  private _record_write_back(ev: SessionWriteBackEvent): SessionWriteBackEvent {
    this._write_back_count += 1;
    if (ev.idempotency_key) {
      this._all_emitted_wb_keys.add(ev.idempotency_key);
    }
    return ev;
  }

  private _reset_auto_respond(): void {
    this._auto_respond_state = "idle";
    this._auto_respond_target_resp_id = null;
  }

  private _enqueue_event(ev: RealtimeOutputEvent): void {
    this._side_queue.push(ev);
    if (this._side_wake !== null) {
      this._side_wake.set();
    }
  }

  private _pop_one_side_event(): RealtimeOutputEvent | null {
    if (this._side_queue.length === 0) {
      if (this._side_wake !== null) {
        this._side_wake.clear();
      }
      return null;
    }
    const ev = this._side_queue.shift()!;
    if (this._side_queue.length === 0 && this._side_wake !== null) {
      this._side_wake.clear();
    }
    return ev;
  }

  private _has_pending_tools_for_response(response_id: string): boolean {
    for (const p of this._pending_tools.values()) {
      if (p.response_id === response_id) {
        return true;
      }
    }
    return false;
  }

  drain_undelivered_write_backs(): SessionWriteBackEvent[] {
    const out: SessionWriteBackEvent[] = [];
    const remaining: RealtimeOutputEvent[] = [];
    while (this._side_queue.length > 0) {
      const ev = this._side_queue.shift()!;
      if (ev instanceof SessionWriteBackEvent) {
        if (!this._yielded_wb_keys.has(ev.idempotency_key)) {
          this._yielded_wb_keys.add(ev.idempotency_key);
          out.push(ev);
        }
      } else {
        remaining.push(ev);
      }
    }
    this._side_queue = remaining;
    if (this._side_queue.length === 0 && this._side_wake !== null) {
      this._side_wake.clear();
    }
    return out;
  }

  // ── Start / lifecycle ────────────────────────────────────────────────────

  async start(opts: BridgeStartOptions = {}): Promise<HistoryReplayReport> {
    if (this._session !== null) {
      throw new RealtimeSessionStateError("RealtimeSessionBridge has already been started");
    }

    const seed =
      opts.history_seed ??
      build_realtime_history_seed(opts.history_messages ?? [], {
        summary: opts.summary ?? null,
        compaction: opts.compaction ?? null,
        recent_message_limit: opts.recent_message_limit === undefined ? 24 : opts.recent_message_limit,
        max_history_chars: opts.max_history_chars ?? 24_000,
        projection_config: opts.projection_config ?? null,
        include_tool_history: opts.include_tool_history ?? true,
        include_inline_images: opts.include_inline_images ?? false,
      });

    this._seeded_call_ids = new Set(seed.seeded_call_ids);
    const session = await this._client.connect(this._config, {
      history_seed: seed,
      extra_headers: opts.extra_headers ?? null,
    });
    this._session = session;
    const report =
      session.initial_history_report ??
      new HistoryReplayReport({
        mode: "none",
        audio_lossless: !seed.contains_unrecoverable_audio,
        lossless: seed.lossless && seed.warnings.length === 0,
        warnings: seed.warnings,
        seeded_call_ids: seed.seeded_call_ids,
      });
    this._history_report = report;
    this._enqueue_event(new HistorySeedApplied({ report }));
    return report;
  }

  private _require_open_session(): RealtimeSession {
    if (this._closing_or_ended || this._ended) {
      throw new RealtimeSessionClosedError("RealtimeSessionBridge is closing or has already ended");
    }
    if (this._session === null || !this._session.is_open) {
      throw new RealtimeSessionClosedError("RealtimeSessionBridge does not have an open session");
    }
    return this._session;
  }

  // ── Inbound media / text forwarding ──────────────────────────────────────

  async append_audio(audio: Uint8Array, opts?: { format?: AudioFormat | null }): Promise<void> {
    await this._require_open_session().append_audio(audio, opts);
  }

  async commit_audio(): Promise<void> {
    await this._require_open_session().commit_audio();
  }

  async clear_audio(): Promise<void> {
    await this._require_open_session().clear_audio();
  }

  async append_image(
    image: Uint8Array,
    opts?: {
      mime_type?: string;
      detail?: "auto" | "low" | "high";
      record_in_session?: boolean;
      caption?: string;
    },
  ): Promise<string | null> {
    await this._require_open_session().append_image(image, {
      mime_type: opts?.mime_type ?? "image/jpeg",
      detail: opts?.detail ?? "auto",
    });
    if (this._closing_or_ended || this._ended) {
      throw new RealtimeSessionClosedError("Realtime call ended while image upload was in flight");
    }
    if (opts?.record_in_session) {
      const item_id = `img_${_uuidHex10()}`;
      const causal = this._next_causal_index();
      const msg = make_user_transcript_message(
        opts.caption ?? "[Image frame sent during realtime call]",
        {
          call_id: this._call_id,
          item_id,
          modality: "image",
          fidelity: "media_placeholder",
        },
      );
      const wb = this._record_write_back(
        new SessionWriteBackEvent({
          session_id: this._session_id,
          call_id: this._call_id,
          record_kind: "user_image_placeholder",
          messages: [msg],
          fidelity: "media_placeholder",
          operation: "append",
          idempotency_key: this._next_idempotency_key(`img:${item_id}`),
          causal_index: causal,
          item_id,
        }),
      );
      this._enqueue_event(wb);
      return item_id;
    }
    return null;
  }

  async send_text(
    text: string,
    opts?: {
      role?: "user" | "system";
      item_id?: string | null;
      trigger_response?: boolean;
    },
  ): Promise<string> {
    const session = this._require_open_session();
    const role = opts?.role ?? "user";
    const resolved_id = opts?.item_id ?? `txt_${_uuidHex10()}`;
    const trigger_response = opts?.trigger_response ?? true;
    await session.send_text(text, {
      role,
      item_id: resolved_id,
      trigger_response,
    });
    if (this._closing_or_ended || this._ended) {
      throw new RealtimeSessionClosedError("Realtime call ended while send_text was in flight");
    }
    if (trigger_response) {
      this._reset_auto_respond();
    }
    if (role === "user") {
      const causal = this._next_causal_index();
      const msg = make_user_transcript_message(text, {
        call_id: this._call_id,
        item_id: resolved_id,
        modality: "text",
        fidelity: "exact_text",
      });
      const wb = this._record_write_back(
        new SessionWriteBackEvent({
          session_id: this._session_id,
          call_id: this._call_id,
          record_kind: "user_transcript",
          messages: [msg],
          fidelity: "exact_text",
          operation: "append",
          idempotency_key: this._next_idempotency_key(`txt:${resolved_id}`),
          causal_index: causal,
          item_id: resolved_id,
        }),
      );
      this._enqueue_event(wb);
    }
    return resolved_id;
  }

  // ── Tool call pairing & execution seam ───────────────────────────────────

  async submit_tool_result(
    call_id: string,
    output: unknown,
    opts?: {
      ok?: boolean;
      trigger_response?: boolean | null;
      allow_retry_after_uncertain_delivery?: boolean;
    },
  ): Promise<RealtimeToolResultRecorded> {
    if (this._closing_or_ended || this._ended) {
      throw new RealtimeSessionClosedError("RealtimeSessionBridge is closing or has already ended");
    }
    if (this._completed_tool_ids.has(call_id)) {
      throw new DuplicateToolResultError(`Tool result already submitted for call_id=${JSON.stringify(call_id)}`);
    }
    if (this._aborted_tool_ids.has(call_id)) {
      throw new RealtimeSessionClosedError(`Tool call ${JSON.stringify(call_id)} was already aborted at call end`);
    }
    if (this._in_flight_tool_ids.has(call_id)) {
      throw new DuplicateToolResultError(
        `Tool result submission is already in flight for call_id=${JSON.stringify(call_id)}`,
      );
    }
    const pending = this._pending_tools.get(call_id);
    if (!pending) {
      throw new UnknownToolCallError(`No pending live tool call found for call_id=${JSON.stringify(call_id)}`);
    }
    if (pending.delivery_uncertain && !opts?.allow_retry_after_uncertain_delivery) {
      throw new ToolResultDeliveryAmbiguousError(
        `Previous wire submission for call_id=${JSON.stringify(call_id)} failed mid-flight; ` +
          "delivery outcome is uncertain. Inspect provider state or pass " +
          "allow_retry_after_uncertain_delivery=true to explicitly retry.",
      );
    }

    const session = this._require_open_session();
    const ok = opts?.ok ?? true;
    const output_str = result_to_content(output);

    this._in_flight_tool_ids.add(call_id);
    try {
      await session.submit_tool_result(call_id, output_str, {
        ok,
        tool_name: pending.name,
        trigger_response: false,
      });
    } catch (err) {
      this._in_flight_tool_ids.delete(call_id);
      if (err instanceof RealtimeUnsupportedOperationError || err instanceof RealtimeSessionClosedError) {
        throw err;
      }
      if (!this._aborted_tool_ids.has(call_id) && !this._ended) {
        pending.delivery_uncertain = true;
      }
      throw err;
    }

    this._in_flight_tool_ids.delete(call_id);
    if (this._aborted_tool_ids.has(call_id) || this._closing_or_ended || this._ended) {
      throw new RealtimeSessionClosedError(
        `Realtime call ended while tool result for call_id=${JSON.stringify(call_id)} was in flight`,
      );
    }

    this._pending_tools.delete(call_id);
    this._completed_tool_ids.add(call_id);
    this._tool_calls_completed += 1;

    const batch_key = pending.batch_key || pending.response_id || `single:${call_id}`;
    let batch = this._tool_batches.get(batch_key);
    if (!batch) {
      batch = {
        batch_key,
        response_id: pending.response_id,
        causal_index: pending.causal_index,
        calls: [pending],
        results: new Map(),
        sealed: true,
        flushed: false,
      };
      this._tool_batches.set(batch_key, batch);
    }

    batch.results.set(
      call_id,
      make_tool_result_message(call_id, output_str, {
        call_id: this._call_id,
        tool_name: pending.name,
        ok,
        fidelity: "exact_structured",
      }),
    );

    const recorded = new RealtimeToolResultRecorded({
      call_id,
      tool_name: pending.name,
      output: output_str,
      ok,
    });
    this._enqueue_event(recorded);

    if (batch.sealed && _batchAllAnswered(batch) && !batch.flushed) {
      const wb = this._flush_tool_batch_atomic(batch);
      if (wb !== null) {
        this._enqueue_event(wb);
      }
    }

    let siblings_remaining = false;
    for (const p of this._pending_tools.values()) {
      if ((p.batch_key || p.response_id || `single:${p.call_id}`) === batch_key) {
        siblings_remaining = true;
        break;
      }
    }
    const orig_status =
      pending.response_id !== null ? this._response_terminal_status.get(pending.response_id) ?? null : null;
    const orig_aborted =
      orig_status === "cancelled" || orig_status === "failed" || orig_status === "incomplete";

    let should_respond = false;
    const trigger_response = opts?.trigger_response ?? null;
    if (trigger_response === true) {
      this._reset_auto_respond();
      should_respond = true;
    } else if (trigger_response === null && this._policy.auto_respond_when_all_tools_done) {
      if (siblings_remaining || orig_aborted) {
        should_respond = false;
      } else if (this._active_response_id !== null) {
        this._auto_respond_state = "awaiting_response_done";
        this._auto_respond_target_resp_id = this._active_response_id;
        should_respond = false;
      } else {
        this._reset_auto_respond();
        should_respond = true;
      }
    }

    if (should_respond) {
      await session.request_response();
    }

    return recorded;
  }

  async dispatch_tool_call(
    event: RealtimeToolCallRequested,
    executor: ToolExecutor,
    ctx: ToolContext,
    opts?: { trigger_response?: boolean | null },
  ): Promise<ToolOutcome> {
    if (this._closing_or_ended || this._ended) {
      throw new RealtimeSessionClosedError("RealtimeSessionBridge is closing or has already ended");
    }
    const call: ToolCall = event.to_tool_call();
    const outcome = await executor.execute(call, ctx);
    await this.submit_tool_result(event.call_id, outcome.value, {
      ok: outcome.ok,
      trigger_response: opts?.trigger_response ?? null,
    });
    return outcome;
  }

  // ── Interruption / barge-in ──────────────────────────────────────────────

  async interrupt(opts?: {
    audio_end_ms?: number | null;
    heard_transcript?: string | null;
    item_id?: string | null;
    reason?: string;
  }): Promise<ResponseInterrupted> {
    const session = this._require_open_session();
    const audio_end_ms = opts?.audio_end_ms ?? null;
    const heard_transcript = opts?.heard_transcript ?? null;
    const reason = opts?.reason ?? "user_interrupt";
    const target_response_id = this._active_response_id;

    let target_item_id: string | null;
    if (opts?.item_id != null) {
      target_item_id = opts.item_id;
    } else if (this._active_response_id !== null) {
      target_item_id = this._current_response_assistant_item_id;
    } else {
      target_item_id = this._last_completed_audio_item_id;
    }

    if (
      target_response_id !== null &&
      !this._cancelled_response_ids.has(target_response_id) &&
      session.capabilities.supports_response_cancel
    ) {
      this._cancelled_response_ids.add(target_response_id);
      try {
        await session.cancel_response({ response_id: target_response_id, reason });
      } catch (err) {
        if (!(err instanceof RealtimeUnsupportedOperationError)) {
          throw err;
        }
      }
    }

    const target_buf = this._find_assistant_buffer_for_interrupt(target_item_id);
    const is_audio_target =
      target_buf === null ? true : target_buf.modality === "audio" || target_buf.has_audio;

    let truncation_supported = session.capabilities.supports_item_truncate;
    if (
      audio_end_ms !== null &&
      target_item_id &&
      is_audio_target &&
      this._policy.truncate_assistant_audio_on_interrupt
    ) {
      if (truncation_supported) {
        try {
          await session.truncate_assistant_audio(target_item_id, Math.max(0, Math.trunc(audio_end_ms)));
        } catch (err) {
          if (err instanceof RealtimeUnsupportedOperationError) {
            truncation_supported = false;
          } else {
            throw err;
          }
        }
      } else {
        truncation_supported = false;
      }
    } else if (!is_audio_target) {
      truncation_supported = false;
    }

    if (
      this._policy.clear_output_audio_buffer_on_interrupt &&
      session.capabilities.supports_output_audio_clear
    ) {
      try {
        await session.clear_output_audio();
      } catch (err) {
        if (!(err instanceof RealtimeUnsupportedOperationError)) {
          throw err;
        }
      }
    }

    if (this._closing_or_ended || this._ended) {
      throw new RealtimeSessionClosedError("Realtime call ended while interrupt was in flight");
    }
    this._reset_auto_respond();
    this._interruptions += 1;
    const interrupted_event = new ResponseInterrupted({
      response_id: target_response_id,
      item_id: target_item_id,
      reason,
      truncated_at_ms: is_audio_target ? audio_end_ms : null,
      truncation_supported,
    });
    this._enqueue_event(interrupted_event);

    const wb = this._finalize_interrupted_assistant_turn({
      target_buf,
      item_id: target_item_id,
      audio_end_ms: is_audio_target ? audio_end_ms : null,
      heard_transcript,
    });
    if (wb !== null) {
      this._enqueue_event(wb);
    }
    return interrupted_event;
  }

  // ── End call & cleanup ───────────────────────────────────────────────────

  async end_call(opts?: {
    reason?: RealtimeCloseReason;
    code?: number;
    detail?: string;
    emit_to_events?: boolean;
  }): Promise<RealtimeCallSummary> {
    const reason = opts?.reason ?? "call_ended";
    const code = opts?.code ?? 1000;
    const detail = opts?.detail ?? "";
    const emit_to_events = opts?.emit_to_events ?? false;

    this._closing_or_ended = true;
    this._reset_auto_respond();
    const final_wbs = this._flush_all_on_end(reason);

    let undelivered: SessionWriteBackEvent[];
    if (emit_to_events && this._events_consumer_active) {
      for (const wb of final_wbs) {
        this._enqueue_event(wb);
      }
      undelivered = [];
    } else {
      const pre = this.drain_undelivered_write_backs();
      const extra: SessionWriteBackEvent[] = [];
      for (const wb of final_wbs) {
        if (!this._yielded_wb_keys.has(wb.idempotency_key)) {
          this._yielded_wb_keys.add(wb.idempotency_key);
          extra.push(wb);
        }
      }
      undelivered = [...pre, ...extra];
    }
    if (this._side_wake !== null) {
      this._side_wake.set();
    }

    if (this._session !== null) {
      await this._session.close({ reason, code, detail });
    }
    if (this._saved_session_iter !== null) {
      const savedIter = this._saved_session_iter;
      this._saved_session_iter = null;
      this._saved_next_box = null;
      if (typeof savedIter.return === "function") {
        savedIter.return().catch(() => {});
      }
    }

    return new RealtimeCallSummary({
      call_id: this._call_id,
      session_id: this._session_id,
      provider: this._client.provider,
      model: this._client.model,
      close_reason: reason,
      history_replay_report: this._history_report,
      write_back_count: this._write_back_count,
      tool_calls_completed: this._tool_calls_completed,
      tool_calls_aborted: this._tool_calls_aborted,
      interruptions: this._interruptions,
      tool_calls_uncertain: this._tool_calls_uncertain,
      final_write_backs: undelivered,
    });
  }

  // ── Unified wakeable event stream ────────────────────────────────────────

  private _should_yield_event(ev: RealtimeOutputEvent): boolean {
    if (ev instanceof SessionWriteBackEvent) {
      if (ev.idempotency_key && this._yielded_wb_keys.has(ev.idempotency_key)) {
        return false;
      }
      if (ev.idempotency_key) {
        this._yielded_wb_keys.add(ev.idempotency_key);
      }
    }
    return true;
  }

  async *events(): AsyncIterableIterator<RealtimeOutputEvent> {
    if (this._session === null) {
      throw new RealtimeSessionStateError("Call bridge.start() before iterating bridge.events()");
    }
    if (this._events_consumer_active) {
      throw new RealtimeSessionStateError("RealtimeSessionBridge.events() supports a single active consumer");
    }

    const wake = new _WakeSignal();
    this._side_wake = wake;
    if (this._side_queue.length > 0) {
      wake.set();
    }
    this._events_consumer_active = true;

    const session = this._session;
    const sessionIter =
      this._saved_session_iter ?? session.events()[Symbol.asyncIterator]();
    this._saved_session_iter = null;
    type NextBox = {
      settled: boolean;
      res?: IteratorResult<RealtimeOutputEvent>;
      err?: unknown;
      hasErr?: boolean;
    };
    let nextBox: NextBox | null = this._saved_next_box;
    this._saved_next_box = null;
    let cancelWake: (() => void) | null = null;
    let finishedNormally = false;

    const armNextPull = () => {
      if (nextBox !== null) {
        return;
      }
      const box: NextBox = { settled: false };
      nextBox = box;
      // Attach EXACTLY ONE `.then` reaction per session pull (zero O(K) reaction accumulation on repeated wakes!).
      sessionIter.next().then(
        (res) => {
          box.settled = true;
          box.res = res;
          this._side_wake?.set();
        },
        (err: unknown) => {
          box.settled = true;
          box.err = err;
          box.hasErr = true;
          this._side_wake?.set();
        },
      );
    };

    try {
      while (true) {
        while (true) {
          const side_ev = this._pop_one_side_event();
          if (side_ev === null) {
            break;
          }
          if (this._should_yield_event(side_ev)) {
            yield side_ev;
          }
        }

        armNextPull();
        if (nextBox !== null && !nextBox.settled) {
          const wakeWait = wake.waitCancellable();
          cancelWake = wakeWait.cancel;
          await wakeWait.promise;
          cancelWake();
          cancelWake = null;
        }

        // Drain any side events triggered by wake first
        if (nextBox !== null && !nextBox.settled) {
          while (true) {
            const side_ev = this._pop_one_side_event();
            if (side_ev === null) {
              break;
            }
            if (this._should_yield_event(side_ev)) {
              yield side_ev;
            }
          }
          continue;
        }

        const settledBox = nextBox!;
        nextBox = null;
        if (settledBox.hasErr) {
          finishedNormally = true;
          throw settledBox.err;
        }
        if (settledBox.res!.done) {
          finishedNormally = true;
          break;
        }
        const event = settledBox.res!.value;

        if (this._closing_or_ended) {
          if (event instanceof RealtimeSessionEnded) {
            while (true) {
              const side_ev = this._pop_one_side_event();
              if (side_ev === null) {
                break;
              }
              if (this._should_yield_event(side_ev)) {
                yield side_ev;
              }
            }
            if (this._should_yield_event(event)) {
              yield event;
            }
            break;
          }
          continue;
        }

        if (event instanceof RealtimeToolCallRequested) {
          if (
            this._seeded_call_ids.has(event.call_id) ||
            this._seen_live_call_ids.has(event.call_id)
          ) {
            continue;
          }
        }

        const derived = await this._handle_output_event(event);
        for (const d_ev of derived) {
          this._enqueue_event(d_ev);
        }
        if (this._should_yield_event(event)) {
          yield event;
        }
        while (true) {
          const side_ev = this._pop_one_side_event();
          if (side_ev === null) {
            break;
          }
          if (this._should_yield_event(side_ev)) {
            yield side_ev;
          }
        }
      }

      while (true) {
        const side_ev = this._pop_one_side_event();
        if (side_ev === null) {
          break;
        }
        if (this._should_yield_event(side_ev)) {
          yield side_ev;
        }
      }
      for (const wb of this._flush_all_on_end(session.close_reason ?? "server_close")) {
        this._enqueue_event(wb);
      }
      while (true) {
        const side_ev = this._pop_one_side_event();
        if (side_ev === null) {
          break;
        }
        if (this._should_yield_event(side_ev)) {
          yield side_ev;
        }
      }
    } finally {
      if (cancelWake !== null) {
        cancelWake();
        cancelWake = null;
      }
      this._events_consumer_active = false;
      this._side_wake = null;
      if (finishedNormally || this._closing_or_ended || this._ended) {
        this._saved_session_iter = null;
        this._saved_next_box = null;
        if (typeof sessionIter.return === "function") {
          if (nextBox === null || nextBox.settled) {
            try {
              await sessionIter.return();
            } catch {
              // ignore
            }
          }
        }
      } else {
        // Early break while session is still open: preserve sessionIter & in-flight nextBox
        // so a subsequent `bridge.events()` resumes cleanly without `RealtimeSessionStateError`
        // AND without deadlocking on an idle socket recv_text()!
        this._saved_session_iter = sessionIter;
        this._saved_next_box = nextBox;
      }
    }
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<RealtimeOutputEvent> {
    return this.events();
  }

  // ── Internal state transitions ───────────────────────────────────────────

  private async _handle_output_event(event: RealtimeOutputEvent): Promise<RealtimeOutputEvent[]> {
    const emitted: RealtimeOutputEvent[] = [];
    if (this._closing_or_ended) {
      return emitted;
    }

    if (event instanceof ProviderRawOutput) {
      if (event.event_type === "response.output_item.added") {
        const raw_item = event.payload["item"];
        if (raw_item && typeof raw_item === "object" && !Array.isArray(raw_item)) {
          const item_dict = raw_item as Record<string, unknown>;
          if (item_dict["type"] === "message" && item_dict["role"] === "assistant") {
            const raw_id = item_dict["id"];
            if (typeof raw_id === "string" && raw_id) {
              this._current_response_assistant_item_id = raw_id;
            }
          }
        }
      }
      return emitted;
    }

    if (event instanceof UserSpeechStarted) {
      this._reset_auto_respond();
      if (
        this._active_response_id !== null &&
        !this._cancelled_response_ids.has(this._active_response_id) &&
        this._policy.cancel_active_response_on_user_speech &&
        this._session !== null &&
        this._session.is_open
      ) {
        this._cancelled_response_ids.add(this._active_response_id);
        try {
          await this._session.cancel_response({
            response_id: this._active_response_id,
            reason: "user_speech_started",
          });
        } catch (err) {
          if (!(err instanceof RealtimeUnsupportedOperationError) && !(err instanceof RealtimeError)) {
            throw err;
          }
        }
        this._interruptions += 1;
        emitted.push(
          new ResponseInterrupted({
            response_id: this._active_response_id,
            item_id: this._current_response_assistant_item_id,
            reason: "user_speech_started",
            truncated_at_ms: null,
            truncation_supported: this._session.capabilities.supports_item_truncate,
          }),
        );
      }
      return emitted;
    }

    if (event instanceof InputAudioCommitted) {
      if (event.item_id) {
        let state = this._user_items.get(event.item_id);
        if (!state) {
          state = {
            item_id: event.item_id,
            previous_item_id: event.previous_item_id,
            causal_index: this._next_causal_index(),
            anchored: false,
            partial_chunks: [],
            completed_transcript: null,
            failed: false,
            finalized_on_end: false,
          };
          this._user_items.set(event.item_id, state);
        }
        if (
          this._policy.write_back_mode === "anchor_and_replace" &&
          !state.anchored &&
          state.completed_transcript === null
        ) {
          state.anchored = true;
          const msg = make_user_audio_placeholder_message({
            call_id: this._call_id,
            item_id: event.item_id,
            previous_item_id: event.previous_item_id,
          });
          emitted.push(
            this._record_write_back(
              new SessionWriteBackEvent({
                session_id: this._session_id,
                call_id: this._call_id,
                record_kind: "user_audio_placeholder",
                messages: [msg],
                fidelity: "pending_asr_transcript",
                operation: "append",
                idempotency_key: this._next_idempotency_key(`u_anchor:${event.item_id}`),
                causal_index: state.causal_index,
                item_id: event.item_id,
                previous_item_id: event.previous_item_id,
              }),
            ),
          );
        }
      }
      return emitted;
    }

    if (event instanceof UserTranscriptDelta) {
      if (event.item_id) {
        let state = this._user_items.get(event.item_id);
        if (!state) {
          state = {
            item_id: event.item_id,
            previous_item_id: null,
            causal_index: this._next_causal_index(),
            anchored: false,
            partial_chunks: [],
            completed_transcript: null,
            failed: false,
            finalized_on_end: false,
          };
          this._user_items.set(event.item_id, state);
        }
        state.partial_chunks.push(event.delta);
      }
      return emitted;
    }

    if (event instanceof UserTranscriptDone) {
      const item_id = event.item_id || `usr_${this._causal_seq}`;
      let state = this._user_items.get(item_id);
      if (!state) {
        state = {
          item_id,
          previous_item_id: null,
          causal_index: this._next_causal_index(),
          anchored: false,
          partial_chunks: [],
          completed_transcript: null,
          failed: false,
          finalized_on_end: false,
        };
        this._user_items.set(item_id, state);
      }
      if (state.completed_transcript === event.transcript) {
        return emitted;
      }
      const was_anchored_or_emitted =
        state.anchored ||
        state.completed_transcript !== null ||
        state.failed ||
        state.finalized_on_end;
      state.completed_transcript = event.transcript;
      state.failed = false;
      const fidelity: WriteBackFidelity =
        event.fidelity === "client_text" ? "exact_text" : "asr_transcript_only";
      const msg = make_user_transcript_message(event.transcript, {
        call_id: this._call_id,
        item_id,
        previous_item_id: state.previous_item_id,
        modality: event.fidelity === "client_text" ? "text" : "audio",
        fidelity,
      });
      emitted.push(
        this._record_write_back(
          new SessionWriteBackEvent({
            session_id: this._session_id,
            call_id: this._call_id,
            record_kind: "user_transcript",
            messages: [msg],
            fidelity,
            operation: was_anchored_or_emitted ? "replace" : "append",
            idempotency_key: this._next_idempotency_key(`u_done:${item_id}`),
            causal_index: state.causal_index,
            item_id,
            previous_item_id: state.previous_item_id,
            replaces_item_id: was_anchored_or_emitted ? item_id : null,
            replaces_external_id: was_anchored_or_emitted
              ? make_realtime_external_id(this._call_id, item_id)
              : null,
          }),
        ),
      );
      return emitted;
    }

    if (event instanceof UserTranscriptFailed) {
      const item_id = event.item_id;
      if (item_id && this._user_items.has(item_id)) {
        const state = this._user_items.get(item_id)!;
        if (!state.failed && state.completed_transcript === null) {
          state.failed = true;
          const msg = make_user_transcript_message(
            `[User audio transcription failed: ${event.error_message || event.error_code || "unknown"}]`,
            {
              call_id: this._call_id,
              item_id,
              previous_item_id: state.previous_item_id,
              modality: "audio",
              fidelity: "asr_failed",
            },
          );
          emitted.push(
            this._record_write_back(
              new SessionWriteBackEvent({
                session_id: this._session_id,
                call_id: this._call_id,
                record_kind: "user_transcript_failed",
                messages: [msg],
                fidelity: "asr_failed",
                operation: state.anchored ? "replace" : "append",
                idempotency_key: this._next_idempotency_key(`u_fail:${item_id}`),
                causal_index: state.causal_index,
                item_id,
                previous_item_id: state.previous_item_id,
                replaces_item_id: state.anchored ? item_id : null,
                replaces_external_id: state.anchored
                  ? make_realtime_external_id(this._call_id, item_id)
                  : null,
              }),
            ),
          );
        }
      }
      return emitted;
    }

    if (event instanceof ResponseStarted) {
      if (
        this._auto_respond_state === "awaiting_response_done" &&
        this._auto_respond_target_resp_id !== event.response_id
      ) {
        this._reset_auto_respond();
      }
      this._active_response_id = event.response_id;
      this._current_response_assistant_item_id = null;
      this._current_response_assistant_key = null;
      this._active_anon_keys.clear();
      return emitted;
    }

    if (event instanceof AssistantAudioDelta) {
      const key = this._assistant_buffer_key(event.item_id, event.response_id, "audio", event.content_index);
      const buf = this._get_or_create_assistant_buffer(
        key,
        event.item_id,
        event.response_id,
        "audio",
        event.content_index,
      );
      buf.has_audio = true;
      this._current_response_assistant_key = key;
      if (event.item_id) {
        this._current_response_assistant_item_id = event.item_id;
      }
      return emitted;
    }

    if (event instanceof AssistantTranscriptDelta || event instanceof AssistantTextDelta) {
      const modality: "audio" | "text" = event instanceof AssistantTranscriptDelta ? "audio" : "text";
      const key = this._assistant_buffer_key(event.item_id, event.response_id, modality, event.content_index);
      const buf = this._get_or_create_assistant_buffer(
        key,
        event.item_id,
        event.response_id,
        modality,
        event.content_index,
      );
      if (modality === "audio") {
        buf.has_audio = true;
      }
      if (!buf.client_aligned) {
        buf.chunks.push(event.delta);
      }
      this._current_response_assistant_key = key;
      if (event.item_id) {
        this._current_response_assistant_item_id = event.item_id;
      }
      return emitted;
    }

    if (event instanceof AssistantTranscriptDone || event instanceof AssistantTextDone) {
      const is_audio = event instanceof AssistantTranscriptDone;
      const modality: "audio" | "text" = is_audio ? "audio" : "text";
      const text = is_audio ? event.transcript : event.text;
      const key = this._assistant_buffer_key(event.item_id, event.response_id, modality, event.content_index);
      const buf = this._get_or_create_assistant_buffer(
        key,
        event.item_id,
        event.response_id,
        modality,
        event.content_index,
      );
      if (is_audio) {
        buf.has_audio = true;
      }
      if (event.item_id) {
        this._current_response_assistant_item_id = event.item_id;
      }

      if (buf.client_aligned) {
        return emitted;
      }
      if (buf.interrupted && !text && _bufText(buf)) {
        return emitted;
      }
      if (buf.interrupted && buf.emitted_external_id !== null) {
        return emitted;
      }

      let merged_replaces_ext: string | null = null;
      let alternate_text_meta: string | null = null;
      if (event.item_id && this._assistant_by_item_id.has(event.item_id)) {
        const existing = this._assistant_by_item_id.get(event.item_id)!;
        if (existing !== buf) {
          if (existing.client_aligned || existing.interrupted) {
            buf.finalized = true;
            buf.interrupted = true;
            buf.client_aligned = existing.client_aligned;
            return emitted;
          }
          if (existing.finalized && existing.emitted_external_id !== null) {
            const existingText = _bufText(existing);
            if (existingText === text || !text) {
              buf.finalized = true;
              buf.emitted_external_id = existing.emitted_external_id;
              return emitted;
            }
            if (is_audio && existing.modality === "text") {
              merged_replaces_ext = existing.emitted_external_id;
              alternate_text_meta = existingText;
            } else {
              if (existingText) {
                buf.finalized = true;
                buf.emitted_external_id = existing.emitted_external_id;
                return emitted;
              }
              merged_replaces_ext = existing.emitted_external_id;
            }
          }
        }
      }

      if (buf.finalized && _bufText(buf) === text) {
        return emitted;
      }

      buf.chunks = [text];
      const was_emitted = buf.emitted_external_id !== null || merged_replaces_ext !== null;
      buf.finalized = true;
      if (is_audio && buf.item_id) {
        this._last_completed_audio_item_id = buf.item_id;
      }

      const fidelity: WriteBackFidelity = buf.interrupted
        ? "truncated_on_interrupt"
        : is_audio
          ? "assistant_transcript_only"
          : "exact_text";
      const resolved_item_id = buf.item_id || `asst_${buf.causal_index}`;
      const ext_id = merged_replaces_ext ?? make_realtime_external_id(this._call_id, resolved_item_id);
      buf.emitted_external_id = ext_id;
      if (buf.item_id) {
        this._assistant_by_item_id.set(buf.item_id, buf);
      }
      const msg = make_assistant_transcript_message(text, {
        call_id: this._call_id,
        item_id: resolved_item_id,
        response_id: buf.response_id,
        modality,
        fidelity,
        interrupted: buf.interrupted,
        heard_audio_end_ms: buf.heard_audio_end_ms,
        transcript_may_exceed_heard_audio: buf.interrupted,
      });
      if (alternate_text_meta !== null) {
        const rt_meta = msg["realtime"] as Record<string, unknown>;
        rt_meta["dual_modality_diverged"] = true;
        rt_meta["text_modality_content"] = alternate_text_meta;
      }
      emitted.push(
        this._record_write_back(
          new SessionWriteBackEvent({
            session_id: this._session_id,
            call_id: this._call_id,
            record_kind: buf.interrupted
              ? "interrupted_assistant_transcript"
              : is_audio
                ? "assistant_transcript"
                : "assistant_text",
            messages: [msg],
            fidelity,
            operation: was_emitted ? "replace" : "append",
            idempotency_key: this._next_idempotency_key(`a_done:${resolved_item_id}`),
            causal_index: buf.causal_index,
            item_id: resolved_item_id,
            replaces_item_id: was_emitted ? resolved_item_id : null,
            replaces_external_id: was_emitted ? ext_id : null,
            interrupted: buf.interrupted,
            heard_audio_end_ms: buf.heard_audio_end_ms,
            transcript_may_exceed_heard_audio: buf.interrupted,
          }),
        ),
      );
      return emitted;
    }

    if (event instanceof ConversationItemTruncated) {
      const buf = this._find_assistant_buffer_for_interrupt(event.item_id);
      if (buf !== null) {
        buf.interrupted = true;
        buf.heard_audio_end_ms = event.audio_end_ms;
      }
      return emitted;
    }

    if (event instanceof RealtimeToolCallRequested) {
      this._seen_live_call_ids.add(event.call_id);
      const resp_id = event.response_id || this._active_response_id;
      const base_key = resp_id || `single:${event.call_id}`;
      const existing_batch = this._tool_batches.get(base_key);
      const batch_key =
        existing_batch && existing_batch.flushed ? `${base_key}:late:${event.call_id}` : base_key;

      const pending = new PendingToolCall({
        call_id: event.call_id,
        name: event.name,
        arguments: event.arguments,
        response_id: resp_id,
        item_id: event.item_id,
        causal_index: this._next_causal_index(),
        batch_key,
      });
      this._pending_tools.set(event.call_id, pending);
      let batch = this._tool_batches.get(batch_key);
      if (!batch) {
        batch = {
          batch_key,
          response_id: resp_id,
          causal_index: pending.causal_index,
          calls: [],
          results: new Map(),
          sealed: resp_id === null || this._active_response_id !== resp_id,
          flushed: false,
        };
        this._tool_batches.set(batch_key, batch);
      }
      batch.calls.push(pending);
      return emitted;
    }

    if (event instanceof ResponseDone) {
      const resp_id = event.response_id || this._active_response_id;
      const is_current_response =
        resp_id === null ||
        this._active_response_id === null ||
        this._active_response_id === resp_id;
      if (is_current_response && resp_id === this._active_response_id) {
        this._active_response_id = null;
      }

      if (event.status === "cancelled" || event.status === "incomplete") {
        const flushed_cancel_items = new Set<string>();
        const candidate_keys: string[] = [];
        if (is_current_response && this._current_response_assistant_key !== null) {
          candidate_keys.push(this._current_response_assistant_key);
        }
        for (const [k, b] of this._assistant_turns.entries()) {
          if (
            !candidate_keys.includes(k) &&
            ((resp_id !== null && b.response_id === resp_id) ||
              (is_current_response &&
                this._current_response_assistant_item_id !== null &&
                b.item_id === this._current_response_assistant_item_id))
          ) {
            candidate_keys.push(k);
          }
        }
        for (const k of candidate_keys) {
          const buf = this._assistant_turns.get(k);
          if (!buf || buf.finalized || buf.client_aligned) {
            continue;
          }
          if (buf.item_id && flushed_cancel_items.has(buf.item_id)) {
            buf.finalized = true;
            continue;
          }
          let has_text = Boolean(_bufText(buf));
          if (!has_text && buf.item_id) {
            for (const [sibKey, sib] of this._assistant_turns.entries()) {
              if (sibKey.startsWith(`${buf.item_id}\0`) && _bufText(sib)) {
                has_text = true;
                break;
              }
            }
          }
          if (!has_text) {
            continue;
          }
          const wb = this._finalize_interrupted_assistant_turn({
            target_buf: buf,
            item_id: buf.item_id,
            audio_end_ms: buf.heard_audio_end_ms,
            heard_transcript: null,
          });
          if (wb !== null) {
            if (buf.item_id) {
              flushed_cancel_items.add(buf.item_id);
            }
            emitted.push(wb);
          }
        }
      }

      if (is_current_response) {
        this._current_response_assistant_key = null;
        this._current_response_assistant_item_id = null;
        this._active_anon_keys.clear();
      }

      if (resp_id !== null) {
        this._response_terminal_status.set(resp_id, event.status);
        const batch = this._tool_batches.get(resp_id);
        if (batch) {
          batch.sealed = true;
          if (_batchAllAnswered(batch) && !batch.flushed) {
            const wb = this._flush_tool_batch_atomic(batch);
            if (wb !== null) {
              emitted.push(wb);
            }
          }
        }

        const matched_target =
          this._auto_respond_state === "awaiting_response_done" &&
          this._auto_respond_target_resp_id === resp_id;
        if (matched_target) {
          this._reset_auto_respond();
          if (
            event.status === "completed" &&
            !this._has_pending_tools_for_response(resp_id) &&
            this._active_response_id === null &&
            !this._closing_or_ended &&
            this._session !== null &&
            this._session.is_open
          ) {
            await this._session.request_response();
          }
        } else if (
          event.status !== "completed" &&
          (this._auto_respond_target_resp_id === null || this._auto_respond_target_resp_id === resp_id)
        ) {
          this._reset_auto_respond();
        }
      }
      return emitted;
    }

    if (
      event instanceof AssistantAudioDone ||
      event instanceof RealtimeErrorEvent ||
      event instanceof RealtimeSessionEnded
    ) {
      return emitted;
    }

    return emitted;
  }

  private _assistant_buffer_key(
    item_id: string | null,
    response_id: string | null,
    modality: "audio" | "text",
    content_index: number,
  ): string {
    if (item_id) {
      return `${item_id}\0${modality}\0${content_index}`;
    }
    if (response_id) {
      return `resp:${response_id}\0${modality}\0${content_index}`;
    }
    const anon_slot = `${modality}\0${content_index}`;
    let existing = this._active_anon_keys.get(anon_slot);
    if (!existing) {
      existing = `anon:${this._causal_seq}`;
      this._active_anon_keys.set(anon_slot, existing);
    }
    return `${existing}\0${modality}\0${content_index}`;
  }

  private _get_or_create_assistant_buffer(
    key: string,
    item_id: string | null,
    response_id: string | null,
    modality: "audio" | "text",
    content_index: number,
  ): _AssistantTurnBuffer {
    let buf = this._assistant_turns.get(key);
    if (!buf) {
      buf = {
        item_id,
        response_id: response_id || this._active_response_id,
        causal_index: this._next_causal_index(),
        modality,
        content_index,
        chunks: [],
        finalized: false,
        emitted_external_id: null,
        interrupted: false,
        client_aligned: false,
        heard_audio_end_ms: null,
        has_audio: modality === "audio",
      };
      this._assistant_turns.set(key, buf);
    } else {
      if (item_id && !buf.item_id) {
        buf.item_id = item_id;
      }
      if (response_id && !buf.response_id) {
        buf.response_id = response_id;
      }
    }
    if (item_id && !this._assistant_by_item_id.has(item_id)) {
      this._assistant_by_item_id.set(item_id, buf);
    }
    return buf;
  }

  private _find_assistant_buffer_for_interrupt(target_item_id: string | null): _AssistantTurnBuffer | null {
    if (target_item_id) {
      for (const [k, buf] of this._assistant_turns.entries()) {
        if (k.startsWith(`${target_item_id}\0audio\0`)) {
          return buf;
        }
      }
      const byId = this._assistant_by_item_id.get(target_item_id);
      if (byId) {
        return byId;
      }
    }
    if (this._current_response_assistant_key !== null) {
      return this._assistant_turns.get(this._current_response_assistant_key) ?? null;
    }
    return null;
  }

  private _sync_sibling_assistant_buffers(
    item_id: string | null,
    opts: {
      interrupted: boolean;
      client_aligned: boolean;
      heard_audio_end_ms: number | null;
      emitted_external_id: string;
      finalized: boolean;
    },
  ): void {
    if (!item_id) {
      return;
    }
    for (const [k, sibling] of this._assistant_turns.entries()) {
      if (k.startsWith(`${item_id}\0`)) {
        sibling.interrupted = sibling.interrupted || opts.interrupted;
        sibling.client_aligned = sibling.client_aligned || opts.client_aligned;
        if (opts.heard_audio_end_ms !== null) {
          sibling.heard_audio_end_ms = opts.heard_audio_end_ms;
        }
        sibling.emitted_external_id = opts.emitted_external_id;
        if (opts.finalized) {
          sibling.finalized = true;
        }
      }
    }
  }

  private _finalize_interrupted_assistant_turn(opts: {
    target_buf: _AssistantTurnBuffer | null;
    item_id: string | null;
    audio_end_ms: number | null;
    heard_transcript: string | null;
  }): SessionWriteBackEvent | null {
    const buf = opts.target_buf ?? this._find_assistant_buffer_for_interrupt(opts.item_id);
    if (!buf) {
      return null;
    }

    const resolved_item_id = buf.item_id || opts.item_id || `asst_${buf.causal_index}`;
    let existing_ext_id = buf.emitted_external_id;
    if (existing_ext_id === null && buf.item_id && this._assistant_by_item_id.has(buf.item_id)) {
      existing_ext_id = this._assistant_by_item_id.get(buf.item_id)!.emitted_external_id;
    }

    buf.interrupted = true;
    if (opts.audio_end_ms !== null) {
      buf.heard_audio_end_ms = opts.audio_end_ms;
    }

    let text: string;
    if (opts.heard_transcript !== null) {
      buf.chunks = [opts.heard_transcript];
      buf.client_aligned = true;
      text = opts.heard_transcript;
    } else {
      text = _bufText(buf);
      if (!text && buf.item_id) {
        for (const [k, sibling] of this._assistant_turns.entries()) {
          if (k.startsWith(`${buf.item_id}\0`) && sibling !== buf && _bufText(sibling)) {
            text = _bufText(sibling);
            buf.chunks = [text];
            break;
          }
        }
      }
    }

    if (!text && existing_ext_id === null) {
      return null;
    }

    const was_emitted = existing_ext_id !== null;
    buf.finalized = true;
    const ext_id = existing_ext_id ?? make_realtime_external_id(this._call_id, resolved_item_id);
    buf.emitted_external_id = ext_id;
    if (buf.item_id) {
      this._assistant_by_item_id.set(buf.item_id, buf);
      this._sync_sibling_assistant_buffers(buf.item_id, {
        interrupted: true,
        client_aligned: buf.client_aligned,
        heard_audio_end_ms: buf.heard_audio_end_ms,
        emitted_external_id: ext_id,
        finalized: true,
      });
    }

    const fidelity: WriteBackFidelity = buf.client_aligned
      ? "client_aligned_interrupt"
      : this._policy.mark_interrupted_transcript_fidelity
        ? "truncated_on_interrupt"
        : "assistant_transcript_only";
    const may_exceed = !buf.client_aligned;
    const msg = make_assistant_transcript_message(text, {
      call_id: this._call_id,
      item_id: resolved_item_id,
      response_id: buf.response_id,
      modality: buf.modality,
      fidelity,
      interrupted: true,
      heard_audio_end_ms: buf.heard_audio_end_ms,
      transcript_may_exceed_heard_audio: may_exceed,
    });
    return this._record_write_back(
      new SessionWriteBackEvent({
        session_id: this._session_id,
        call_id: this._call_id,
        record_kind: "interrupted_assistant_transcript",
        messages: [msg],
        fidelity,
        operation: was_emitted ? "replace" : "append",
        idempotency_key: this._next_idempotency_key(`a_int:${resolved_item_id}`),
        causal_index: buf.causal_index,
        item_id: resolved_item_id,
        replaces_item_id: was_emitted ? resolved_item_id : null,
        replaces_external_id: was_emitted ? ext_id : null,
        interrupted: true,
        heard_audio_end_ms: buf.heard_audio_end_ms,
        transcript_may_exceed_heard_audio: may_exceed,
      }),
    );
  }

  private _flush_tool_batch_atomic(batch: _ToolBatch): SessionWriteBackEvent | null {
    if (batch.flushed || batch.calls.length === 0) {
      return null;
    }
    batch.flushed = true;
    const tc_objs = batch.calls.map((c) => tool_call_from_realtime(c.call_id, c.name, c.arguments));
    const assistant_msg = make_assistant_tool_calls_message(tc_objs, {
      call_id: this._call_id,
      response_id: batch.response_id,
      batch_id: batch.batch_key,
    });
    const ordered_msgs: Record<string, unknown>[] = [assistant_msg];
    let has_unknown = false;
    let has_abort = false;
    for (const c of batch.calls) {
      const t_msg = batch.results.get(c.call_id);
      if (t_msg) {
        ordered_msgs.push(t_msg);
        const rt_meta = (t_msg["realtime"] as Record<string, unknown> | undefined) ?? {};
        const f = rt_meta["fidelity"];
        if (f === "delivery_unknown") {
          has_unknown = true;
        } else if (f === "synthetic_abort") {
          has_abort = true;
        }
      }
    }
    const fidelity: WriteBackFidelity = has_unknown
      ? "delivery_unknown"
      : has_abort
        ? "synthetic_abort"
        : "exact_structured";
    return this._record_write_back(
      new SessionWriteBackEvent({
        session_id: this._session_id,
        call_id: this._call_id,
        record_kind: "tool_exchange",
        messages: ordered_msgs,
        fidelity,
        operation: "append",
        idempotency_key: this._next_idempotency_key(`tx:${batch.batch_key}`),
        causal_index: batch.causal_index,
        tool_call_id: batch.calls[0]!.call_id,
      }),
    );
  }

  private _flush_all_on_end(reason: RealtimeCloseReason): SessionWriteBackEvent[] {
    if (this._ended) {
      return [];
    }
    this._ended = true;
    const out: SessionWriteBackEvent[] = [];

    // 1. Finalize anchored unresolved user ASR placeholders
    for (const [item_id, state] of Array.from(this._user_items.entries())) {
      if (
        state.anchored &&
        state.completed_transcript === null &&
        !state.failed &&
        !state.finalized_on_end
      ) {
        state.finalized_on_end = true;
        const partial = state.partial_chunks.join("").trim();
        let content: string;
        let record_kind: "user_transcript" | "user_transcript_failed";
        if (partial) {
          content = partial;
          record_kind = "user_transcript";
        } else {
          content = `[User audio transcription incomplete: call ended (${reason}) before ASR finished]`;
          record_kind = "user_transcript_failed";
        }
        const msg = make_user_transcript_message(content, {
          call_id: this._call_id,
          item_id,
          previous_item_id: state.previous_item_id,
          modality: "audio",
          fidelity: "asr_incomplete",
        });
        out.push(
          this._record_write_back(
            new SessionWriteBackEvent({
              session_id: this._session_id,
              call_id: this._call_id,
              record_kind,
              messages: [msg],
              fidelity: "asr_incomplete",
              operation: "replace",
              idempotency_key: this._next_idempotency_key(`u_end:${item_id}`),
              causal_index: state.causal_index,
              item_id,
              previous_item_id: state.previous_item_id,
              replaces_item_id: item_id,
              replaces_external_id: make_realtime_external_id(this._call_id, item_id),
            }),
          ),
        );
      }
    }

    // 2. Flush unfinished assistant turns
    const flushed_item_ids = new Set<string>();
    for (const buf of Array.from(this._assistant_turns.values())) {
      if (buf.finalized || !_bufText(buf)) {
        continue;
      }
      if (buf.item_id && flushed_item_ids.has(buf.item_id)) {
        buf.finalized = true;
        continue;
      }
      const wb = this._finalize_interrupted_assistant_turn({
        target_buf: buf,
        item_id: buf.item_id,
        audio_end_ms: buf.heard_audio_end_ms,
        heard_transcript: null,
      });
      if (wb !== null) {
        if (buf.item_id) {
          flushed_item_ids.add(buf.item_id);
        }
        out.push(wb);
      }
    }

    // 3. Synthesize protocol-pairing tool results & flush unflushed batches
    for (const batch of Array.from(this._tool_batches.values())) {
      if (batch.flushed) {
        continue;
      }
      batch.sealed = true;
      for (const call of batch.calls) {
        if (batch.results.has(call.call_id)) {
          continue;
        }
        this._pending_tools.delete(call.call_id);
        this._aborted_tool_ids.add(call.call_id);
        const was_in_flight = this._in_flight_tool_ids.has(call.call_id);
        const is_uncertain = was_in_flight || call.delivery_uncertain;
        if (this._policy.synthesize_aborted_tool_results_on_call_end) {
          if (is_uncertain) {
            this._tool_calls_uncertain += 1;
            const payload = JSON.stringify({
              status: "unknown",
              execution_status: "unknown",
              delivery_status: "unknown",
              cancelled: false,
              retry_safe: false,
              reason: was_in_flight
                ? `realtime_call_ended_while_in_flight:${reason}`
                : `realtime_call_ended_delivery_uncertain:${reason}`,
              tool_name: call.name,
              in_flight_at_call_end: was_in_flight,
              delivery_uncertain: true,
              note:
                "Realtime call ended while tool execution/delivery status was unknown. " +
                "Do not assume external execution stopped or blindly re-execute.",
            });
            const t_msg = make_tool_result_message(call.call_id, payload, {
              call_id: this._call_id,
              tool_name: call.name,
              ok: null,
              fidelity: "delivery_unknown",
            });
            const rt_meta = t_msg["realtime"] as Record<string, unknown>;
            rt_meta["execution_status"] = "unknown";
            rt_meta["delivery_status"] = "unknown";
            rt_meta["cancelled"] = false;
            rt_meta["retry_safe"] = false;
            batch.results.set(call.call_id, t_msg);
          } else {
            this._tool_calls_aborted += 1;
            const payload = JSON.stringify({
              status: "unknown",
              execution_status: "unknown",
              delivery_status: "not_submitted",
              cancelled: false,
              retry_safe: false,
              reason: `realtime_call_ended:${reason}`,
              tool_name: call.name,
              note:
                "Realtime call ended before a tool result was submitted. " +
                "External execution was not cancelled by the framework; " +
                "verify external state before retrying.",
            });
            const t_msg = make_tool_result_message(call.call_id, payload, {
              call_id: this._call_id,
              tool_name: call.name,
              ok: null,
              fidelity: "synthetic_abort",
            });
            const rt_meta = t_msg["realtime"] as Record<string, unknown>;
            rt_meta["execution_status"] = "unknown";
            rt_meta["delivery_status"] = "not_submitted";
            rt_meta["cancelled"] = false;
            rt_meta["retry_safe"] = false;
            batch.results.set(call.call_id, t_msg);
          }
        }
      }
      if (_batchAllAnswered(batch) || !this._policy.synthesize_aborted_tool_results_on_call_end) {
        const wb = this._flush_tool_batch_atomic(batch);
        if (wb !== null) {
          out.push(wb);
        }
      }
    }

    return out;
  }
}
