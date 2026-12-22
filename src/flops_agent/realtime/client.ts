/**
 * Base abstractions for realtime model clients, live sessions, and injectable transports.
 *
 * Mirror of Python `flops_agent/realtime/client.py`.
 */
import { AsyncQueue, CancelledError } from "../engine/_async.js";
import { result_to_content } from "../tools/schema.js";
import {
  AudioFormat,
  type OutputModality,
  RealtimeCapabilities,
  RealtimeErrorPolicy,
  RealtimeSessionConfig,
} from "./config.js";
import {
  AssistantAudioTruncateInput,
  HistoryItemInject,
  InputAudioAppend,
  InputAudioClear,
  InputAudioCommit,
  InputImageAppend,
  InputTextMessage,
  OutputAudioClearInput,
  type RealtimeCloseReason,
  RealtimeErrorEvent,
  type RealtimeInputEvent,
  type RealtimeOutputEvent,
  RealtimeSessionEnded,
  ResponseCancelInput,
  ResponseCreateInput,
  SessionUpdateInput,
  ToolResultInput,
} from "./events.js";
import {
  HistoryFidelityWarning,
  type HistoryReplayMode,
  HistoryReplayReport,
  type RealtimeHistoryItem,
  RealtimeHistoryMessage,
  RealtimeHistorySeed,
  RealtimeHistoryToolCall,
  RealtimeHistoryToolResult,
  format_history_as_instructions,
} from "./history.js";

export const RealtimeSessionState = {
  IDLE: "idle",
  CONNECTING: "connecting",
  OPEN: "open",
  CLOSING: "closing",
  CLOSED: "closed",
  FAILED: "failed",
} as const;
export type RealtimeSessionState = (typeof RealtimeSessionState)[keyof typeof RealtimeSessionState];

export class RealtimeError extends Error {
  override name: string = "RealtimeError";

  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class RealtimeSessionStateError extends RealtimeError {
  override name: string = "RealtimeSessionStateError";
}

export class RealtimeSessionClosedError extends RealtimeSessionStateError {
  override name: string = "RealtimeSessionClosedError";
}

export class RealtimeUnsupportedOperationError extends RealtimeError {
  override name: string = "RealtimeUnsupportedOperationError";
}

export interface RealtimeWebSocket {
  send_text(data: string): Promise<void>;
  recv_text(): Promise<string | null>;
  close(code?: number, reason?: string): Promise<void>;
  readonly close_code: number | null;
  readonly close_reason: string;
}

export interface RealtimeTransportFactory {
  connect(
    url: string,
    options: {
      headers: Readonly<Record<string, string>>;
      subprotocols?: ReadonlyArray<string>;
      timeout?: number;
    },
  ): Promise<RealtimeWebSocket>;
}

interface _GlobalWsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void, options?: { once?: boolean }): void;
}

class _NodeWebSocketAdapter implements RealtimeWebSocket {
  private _ws: _GlobalWsLike;
  private _frames = new AsyncQueue<string | null | Error>();
  private _closeCode: number | null = null;
  private _closeReason = "";
  private _closed = false;

  constructor(ws: _GlobalWsLike) {
    this._ws = ws;
    ws.addEventListener("message", (ev: { data?: unknown }) => {
      if (this._closed) return;
      const data = ev.data;
      if (typeof data === "string") {
        this._frames.put_nowait(data);
      } else if (data instanceof ArrayBuffer) {
        this._frames.put_nowait(new TextDecoder("utf-8").decode(new Uint8Array(data)));
      } else if (ArrayBuffer.isView(data)) {
        this._frames.put_nowait(
          new TextDecoder("utf-8").decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
        );
      } else {
        this._frames.put_nowait(String(data ?? ""));
      }
    });
    ws.addEventListener("close", (ev: { code?: number; reason?: string }) => {
      if (this._closed) return;
      this._closed = true;
      this._closeCode = typeof ev.code === "number" ? ev.code : 1000;
      this._closeReason = typeof ev.reason === "string" ? ev.reason : "";
      if (this._closeCode === 1000 || this._closeCode === 1001) {
        this._frames.put_nowait(null);
      } else {
        const err = new Error(this._closeReason || `WebSocket closed (${this._closeCode})`);
        (err as unknown as Record<string, unknown>)["code"] = this._closeCode;
        (err as unknown as Record<string, unknown>)["reason"] = this._closeReason;
        this._frames.put_nowait(err);
      }
    });
    ws.addEventListener("error", (ev: { message?: string; error?: unknown }) => {
      if (this._closed) return;
      const err =
        ev.error instanceof Error
          ? ev.error
          : new Error(typeof ev.message === "string" && ev.message ? ev.message : "WebSocket error");
      this._frames.put_nowait(err);
    });
  }

  async send_text(data: string): Promise<void> {
    this._ws.send(data);
  }

  async recv_text(): Promise<string | null> {
    const item = await this._frames.get();
    if (item instanceof Error) {
      throw item;
    }
    return item;
  }

  async close(code: number = 1000, reason: string = ""): Promise<void> {
    if (!this._closed) {
      this._closeCode = code;
      this._closeReason = reason;
      this._closed = true;
      try {
        this._ws.close(code, reason);
      } catch {
        // ignore close error on already-closing socket
      }
      this._frames.put_nowait(null);
    }
  }

  get close_code(): number | null {
    return this._closeCode;
  }

  get close_reason(): string {
    return this._closeReason;
  }
}

export class WebSocketsTransportFactory implements RealtimeTransportFactory {
  readonly max_size: number | null;

  constructor(options: { max_size?: number | null } = {}) {
    this.max_size = options.max_size === undefined ? 16 * 1024 * 1024 : options.max_size;
  }

  async connect(
    url: string,
    options: {
      headers: Readonly<Record<string, string>>;
      subprotocols?: ReadonlyArray<string>;
      timeout?: number;
    },
  ): Promise<RealtimeWebSocket> {
    const WsCtor = (globalThis as unknown as { WebSocket?: new (...args: unknown[]) => _GlobalWsLike })
      .WebSocket;
    if (typeof WsCtor !== "function") {
      throw new RealtimeError(
        "WebSocketsTransportFactory requires Node.js >= 21 global WebSocket or a custom RealtimeTransportFactory",
      );
    }
    const timeoutMs = Math.max(100, Math.round((options.timeout ?? 30.0) * 1000));
    const initOpts: Record<string, unknown> = {};
    if (options.headers && Object.keys(options.headers).length > 0) {
      initOpts["headers"] = { ...options.headers };
    }
    if (options.subprotocols && options.subprotocols.length > 0) {
      initOpts["protocols"] = [...options.subprotocols];
    }
    const ws = Object.keys(initOpts).length > 0 ? new WsCtor(url, initOpts) : new WsCtor(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close(1000, "connect_timeout");
        } catch {
          // ignore
        }
        reject(new RealtimeError(`WebSocket connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        (ev: { message?: string; error?: unknown }) => {
          clearTimeout(timer);
          reject(
            ev.error instanceof Error
              ? ev.error
              : new RealtimeError(ev.message || "WebSocket connection failed"),
          );
        },
        { once: true },
      );
    });
    return new _NodeWebSocketAdapter(ws);
  }
}

function _extractExcCloseCode(exc: unknown): number | null {
  if (!exc || typeof exc !== "object") {
    return null;
  }
  const code = (exc as Record<string, unknown>)["code"];
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

function _extractExcCloseReason(exc: unknown): string {
  if (!exc || typeof exc !== "object") {
    return "";
  }
  const reason = (exc as Record<string, unknown>)["reason"];
  return typeof reason === "string" ? reason : "";
}

export abstract class RealtimeSession {
  protected readonly _provider: string;
  protected readonly _model: string;
  protected readonly _capabilities: RealtimeCapabilities;
  protected readonly _error_policy: RealtimeErrorPolicy;
  protected _state: RealtimeSessionState = "idle";
  protected _close_reason: RealtimeCloseReason | null = null;
  protected _ended_emitted = false;
  protected _consuming_events = false;
  protected _transport_opened = false;
  protected _transport_closed = false;
  protected _seeded_call_ids = new Set<string>();
  protected _initial_history_report: HistoryReplayReport | null = null;

  constructor(options: {
    provider: string;
    model: string;
    capabilities: RealtimeCapabilities;
    error_policy?: RealtimeErrorPolicy | null;
  }) {
    this._provider = options.provider;
    this._model = options.model;
    this._capabilities = options.capabilities;
    this._error_policy = options.error_policy ?? new RealtimeErrorPolicy();
  }

  get provider(): string {
    return this._provider;
  }
  get model(): string {
    return this._model;
  }
  get capabilities(): RealtimeCapabilities {
    return this._capabilities;
  }
  get error_policy(): RealtimeErrorPolicy {
    return this._error_policy;
  }
  get state(): RealtimeSessionState {
    return this._state;
  }
  get is_open(): boolean {
    return this._state === "open";
  }
  get close_reason(): RealtimeCloseReason | null {
    return this._close_reason;
  }
  get seeded_call_ids(): ReadonlySet<string> {
    return new Set(this._seeded_call_ids);
  }
  get initial_history_report(): HistoryReplayReport | null {
    return this._initial_history_report;
  }

  async open(): Promise<void> {
    if (this._state === "open") {
      return;
    }
    if (this._state !== "idle") {
      throw new RealtimeSessionStateError(`Cannot open realtime session in state ${JSON.stringify(this._state)}`);
    }
    this._state = "connecting";
    try {
      await this._open();
    } catch (err) {
      if (err instanceof CancelledError) {
        this._state = "closed";
        this._close_reason = "cancelled";
        throw err;
      }
      this._state = "failed";
      this._close_reason = "error";
      throw err;
    }
    this._transport_opened = true;
    this._transport_closed = false;
    this._state = "open";
  }

  protected async _ensure_transport_closed(options: {
    reason: RealtimeCloseReason;
    code?: number;
    detail?: string;
  }): Promise<void> {
    if (!this._transport_opened || this._transport_closed) {
      return;
    }
    this._transport_closed = true;
    try {
      await this._close({
        reason: options.reason,
        code: options.code ?? 1000,
        detail: options.detail ?? "",
      });
    } catch {
      // Never mask original error during idempotent transport cleanup.
    }
  }

  async close(options: {
    reason?: RealtimeCloseReason;
    code?: number;
    detail?: string;
  } = {}): Promise<void> {
    const reason = options.reason ?? "client_close";
    const code = options.code ?? 1000;
    const detail = options.detail ?? "";
    if (this._state === "idle") {
      this._state = "closed";
      this._close_reason = reason;
      return;
    }
    if (this._state === "failed" || this._state === "closed") {
      await this._ensure_transport_closed({ reason, code, detail });
      return;
    }
    this._state = "closing";
    this._close_reason = reason;
    try {
      await this._ensure_transport_closed({ reason, code, detail });
    } finally {
      if ((this._state as RealtimeSessionState) !== "failed") {
        this._state = "closed";
      }
    }
  }

  protected _ensure_open(): void {
    if (this._state !== "open") {
      throw new RealtimeSessionClosedError(`Realtime session is not open (state=${JSON.stringify(this._state)})`);
    }
  }

  protected _validate_input_capability(event: RealtimeInputEvent): void {
    const caps = this._capabilities;
    if (event instanceof InputAudioAppend && !caps.supports_audio_input) {
      throw new RealtimeUnsupportedOperationError(`Provider ${this._provider} does not support audio input`);
    }
    if (event instanceof InputImageAppend && !caps.supports_image_input) {
      throw new RealtimeUnsupportedOperationError(`Provider ${this._provider} does not support realtime image input`);
    }
    if (event instanceof InputTextMessage && !caps.supports_text_input) {
      throw new RealtimeUnsupportedOperationError(`Provider ${this._provider} does not support realtime text input`);
    }
    if (event instanceof AssistantAudioTruncateInput && !caps.supports_item_truncate) {
      throw new RealtimeUnsupportedOperationError(
        `Provider ${this._provider} (${caps.protocol_mode}) does not declare support for conversation.item.truncate`,
      );
    }
    if (event instanceof OutputAudioClearInput && !caps.supports_output_audio_clear) {
      throw new RealtimeUnsupportedOperationError(
        `Provider ${this._provider} (${caps.protocol_mode}) does not declare support for output_audio_buffer.clear`,
      );
    }
    if (event instanceof ResponseCancelInput && !caps.supports_response_cancel) {
      throw new RealtimeUnsupportedOperationError(`Provider ${this._provider} does not support response.cancel`);
    }
    if (event instanceof HistoryItemInject) {
      if (!caps.supports_conversation_item_create) {
        throw new RealtimeUnsupportedOperationError(
          `Provider ${this._provider} (${caps.protocol_mode}) does not support conversation.item.create history injection`,
        );
      }
      const item = event.item;
      if (
        item instanceof RealtimeHistoryMessage &&
        item.role === "assistant" &&
        !caps.supports_assistant_text_item_create
      ) {
        throw new RealtimeUnsupportedOperationError(
          `Provider ${this._provider} (${caps.protocol_mode}) does not support injecting historical assistant message items`,
        );
      }
      if (item instanceof RealtimeHistoryToolCall && !caps.supports_function_call_item_create) {
        throw new RealtimeUnsupportedOperationError(
          `Provider ${this._provider} (${caps.protocol_mode}) does not support injecting historical function_call items`,
        );
      }
      if (
        item instanceof RealtimeHistoryToolResult &&
        !caps.supports_function_call_output_item_create
      ) {
        throw new RealtimeUnsupportedOperationError(
          `Provider ${this._provider} (${caps.protocol_mode}) does not support injecting historical function_call_output items`,
        );
      }
    }
    if (event instanceof ToolResultInput && !caps.supports_function_call_output_item_create) {
      throw new RealtimeUnsupportedOperationError(
        `Provider ${this._provider} (${caps.protocol_mode}) does not support submitting function_call_output items`,
      );
    }
  }

  async send(event: RealtimeInputEvent): Promise<void> {
    this._ensure_open();
    this._validate_input_capability(event);
    if (event instanceof HistoryItemInject) {
      if (
        event.item instanceof RealtimeHistoryToolCall ||
        event.item instanceof RealtimeHistoryToolResult
      ) {
        this._seeded_call_ids.add(event.item.call_id);
      }
    }
    await this._send_event(event);
  }

  async update_session(config: RealtimeSessionConfig): Promise<void> {
    await this.send(new SessionUpdateInput({ config }));
  }

  async append_audio(audio: Uint8Array, options: { format?: AudioFormat | null } = {}): Promise<void> {
    await this.send(new InputAudioAppend({ audio, format: options.format ?? null }));
  }

  async commit_audio(): Promise<void> {
    await this.send(new InputAudioCommit());
  }

  async clear_audio(): Promise<void> {
    await this.send(new InputAudioClear());
  }

  async append_image(
    image: Uint8Array,
    options: { mime_type?: string; detail?: "auto" | "low" | "high" } = {},
  ): Promise<void> {
    await this.send(
      new InputImageAppend({
        image,
        mime_type: options.mime_type ?? "image/jpeg",
        detail: options.detail ?? "auto",
      }),
    );
  }

  async send_text(
    text: string,
    options: { role?: "user" | "system"; item_id?: string | null; trigger_response?: boolean } = {},
  ): Promise<void> {
    await this.send(
      new InputTextMessage({
        text,
        role: options.role ?? "user",
        item_id: options.item_id ?? null,
        trigger_response: options.trigger_response ?? true,
      }),
    );
  }

  async inject_history_item(
    item: RealtimeHistoryItem,
    options: { previous_item_id?: string | null } = {},
  ): Promise<void> {
    await this.send(
      new HistoryItemInject({ item, previous_item_id: options.previous_item_id ?? null }),
    );
  }

  async submit_tool_result(
    call_id: string,
    output: unknown,
    options: { ok?: boolean; tool_name?: string | null; trigger_response?: boolean } = {},
  ): Promise<void> {
    await this.send(
      new ToolResultInput({
        call_id,
        output: result_to_content(output),
        ok: options.ok ?? true,
        tool_name: options.tool_name ?? null,
        trigger_response: options.trigger_response ?? true,
      }),
    );
  }

  async request_response(
    options: { instructions?: string | null; modalities?: ReadonlyArray<OutputModality> | null } = {},
  ): Promise<void> {
    await this.send(
      new ResponseCreateInput({
        instructions: options.instructions ?? null,
        modalities: options.modalities ?? null,
      }),
    );
  }

  async cancel_response(
    options: { response_id?: string | null; reason?: string } = {},
  ): Promise<void> {
    await this.send(
      new ResponseCancelInput({
        response_id: options.response_id ?? null,
        reason: options.reason ?? "user_interrupt",
      }),
    );
  }

  async truncate_assistant_audio(
    item_id: string,
    audio_end_ms: number,
    options: { content_index?: number } = {},
  ): Promise<void> {
    await this.send(
      new AssistantAudioTruncateInput({
        item_id,
        audio_end_ms,
        content_index: options.content_index ?? 0,
      }),
    );
  }

  async clear_output_audio(): Promise<void> {
    await this.send(new OutputAudioClearInput());
  }

  protected _can_inject_item(item: RealtimeHistoryItem): boolean {
    const caps = this._capabilities;
    if (!caps.supports_conversation_item_create) {
      return false;
    }
    if (item instanceof RealtimeHistoryMessage) {
      return item.role === "assistant" ? caps.supports_assistant_text_item_create : true;
    }
    return caps.supports_function_call_item_create && caps.supports_function_call_output_item_create;
  }

  async inject_history_seed(
    seed: RealtimeHistorySeed,
    options: { config?: RealtimeSessionConfig | null } = {},
  ): Promise<HistoryReplayReport> {
    this._ensure_open();
    for (const cid of seed.seeded_call_ids) {
      this._seeded_call_ids.add(cid);
    }
    const config = options.config ?? null;
    const baseCfg = config ?? new RealtimeSessionConfig();

    if (seed.is_empty) {
      if (config !== null) {
        await this.update_session(config);
      }
      const audioLossless =
        !seed.contains_unrecoverable_audio &&
        !seed.warnings.some(
          (w) => w.code === "audio_not_recoverable" || w.code === "assistant_audio_not_replayable",
        );
      const report = new HistoryReplayReport({
        mode: "none",
        injected_item_count: 0,
        degraded_item_count: 0,
        summary_injected: false,
        audio_lossless: audioLossless,
        lossless: seed.lossless && seed.warnings.length === 0 && audioLossless,
        warnings: seed.warnings,
        seeded_call_ids: seed.seeded_call_ids,
      });
      this._initial_history_report = report;
      return report;
    }

    const warnings: HistoryFidelityWarning[] = [...seed.warnings];
    const caps = this._capabilities;
    const useInstructionsOnly =
      caps.preferred_history_injection === "instructions_context" ||
      !caps.supports_conversation_item_create;

    if (useInstructionsOnly) {
      const droppedInlineImages = seed.items.reduce(
        (acc, it) => acc + (it instanceof RealtimeHistoryMessage ? it.images.length : 0),
        0,
      );
      if (droppedInlineImages > 0) {
        warnings.push(
          new HistoryFidelityWarning({
            code: "media_degraded",
            message: `${droppedInlineImages} inline image(s) could not be injected in instructions_context mode and were replaced with text placeholders.`,
            item_count: droppedInlineImages,
          }),
        );
      }
      const mergedInstructions = format_history_as_instructions(seed, {
        base_instructions: baseCfg.instructions,
        include_items: true,
      });
      await this.update_session(baseCfg.with({ instructions: mergedInstructions }));
      if (seed.items.length > 0) {
        warnings.push(
          new HistoryFidelityWarning({
            code: "flattened_to_instructions",
            message: `Provider ${this._provider} (${caps.protocol_mode}) uses instructions_context history injection; recent structured messages and tool history were flattened into session instructions.`,
            item_count: seed.items.length,
          }),
        );
      }
      const report = new HistoryReplayReport({
        mode: "instructions_context",
        injected_item_count: 0,
        degraded_item_count: seed.items.length,
        summary_injected: Boolean(seed.summary_text),
        audio_lossless: false,
        lossless: false,
        warnings,
        seeded_call_ids: seed.seeded_call_ids,
      });
      this._initial_history_report = report;
      return report;
    }

    let lastNonInjectable = -1;
    for (let idx = 0; idx < seed.items.length; idx++) {
      if (!this._can_inject_item(seed.items[idx]!)) {
        lastNonInjectable = idx;
      }
    }
    let splitIdx = lastNonInjectable + 1;
    let changed = true;
    while (changed) {
      changed = false;
      const degradedCallIds = new Set<string>();
      for (let i = 0; i < splitIdx; i++) {
        const it = seed.items[i]!;
        if (it instanceof RealtimeHistoryToolCall) {
          degradedCallIds.add(it.call_id);
        }
      }
      for (let j = splitIdx; j < seed.items.length; j++) {
        const cand = seed.items[j]!;
        if (cand instanceof RealtimeHistoryToolResult && degradedCallIds.has(cand.call_id)) {
          splitIdx = j + 1;
          changed = true;
          break;
        }
      }
    }

    const degraded = seed.items.slice(0, splitIdx);
    const injectable = seed.items.slice(splitIdx);

    let degradedImgCount = degraded.reduce(
      (acc, it) => acc + (it instanceof RealtimeHistoryMessage ? it.images.length : 0),
      0,
    );
    if (!caps.supports_history_image_item_create) {
      degradedImgCount += injectable.reduce(
        (acc, it) => acc + (it instanceof RealtimeHistoryMessage ? it.images.length : 0),
        0,
      );
    }
    if (degradedImgCount > 0) {
      warnings.push(
        new HistoryFidelityWarning({
          code: "media_degraded",
          message: `${degradedImgCount} inline image(s) cannot be injected structurally by ${this._provider} (${caps.protocol_mode}) and were downgraded to text placeholders.`,
          item_count: degradedImgCount,
        }),
      );
    }

    let mergedInstructions: string;
    if (degraded.length > 0) {
      const degradedSeed = new RealtimeHistorySeed({
        summary_text: seed.summary_text,
        summary_covers_exclusive_end: seed.summary_covers_exclusive_end,
        items: degraded,
        total_source_messages: seed.total_source_messages,
        included_start_index: seed.included_start_index,
        warnings: [],
        lossless: false,
      });
      mergedInstructions = format_history_as_instructions(degradedSeed, {
        base_instructions: baseCfg.instructions,
        include_items: true,
      });
      warnings.push(
        new HistoryFidelityWarning({
          code: "degraded_to_instructions",
          message: `${degraded.length} historical item(s) could not be injected via conversation.item.create and were placed into session instructions preserving chronological order.`,
          item_count: degraded.length,
        }),
      );
    } else if (seed.summary_text) {
      mergedInstructions = format_history_as_instructions(seed, {
        base_instructions: baseCfg.instructions,
        include_items: false,
      });
    } else {
      mergedInstructions = baseCfg.instructions;
    }

    if (config !== null || mergedInstructions !== baseCfg.instructions) {
      await this.update_session(baseCfg.with({ instructions: mergedInstructions }));
    }
    for (const item of injectable) {
      await this.inject_history_item(item);
    }

    const mode: HistoryReplayMode =
      degraded.length > 0 && injectable.length > 0
        ? "mixed"
        : degraded.length > 0
          ? "instructions_context"
          : "conversation_items";

    const audioLossless =
      !seed.contains_unrecoverable_audio &&
      !warnings.some(
        (w) => w.code === "audio_not_recoverable" || w.code === "assistant_audio_not_replayable",
      );
    const report = new HistoryReplayReport({
      mode,
      injected_item_count: injectable.length,
      degraded_item_count: degraded.length,
      summary_injected: Boolean(seed.summary_text),
      audio_lossless: audioLossless,
      lossless: warnings.length === 0 && audioLossless,
      warnings,
      seeded_call_ids: seed.seeded_call_ids,
    });
    this._initial_history_report = report;
    return report;
  }

  protected _transport_close_code(exc?: unknown): number | null {
    return _extractExcCloseCode(exc);
  }

  protected _transport_close_reason(exc?: unknown): string {
    return _extractExcCloseReason(exc);
  }

  async *events(): AsyncIterableIterator<RealtimeOutputEvent> {
    if (this._state === "idle") {
      throw new RealtimeSessionStateError("Cannot iterate events before session.open()");
    }
    if (this._consuming_events) {
      throw new RealtimeSessionStateError("RealtimeSession.events() supports a single active consumer");
    }
    this._consuming_events = true;
    try {
      for await (const event of this._iter_raw_events()) {
        if (event instanceof RealtimeSessionEnded) {
          this._ended_emitted = true;
          this._close_reason = event.reason;
          if (this._state !== "closed" && this._state !== "failed") {
            this._state = event.clean ? "closed" : "failed";
          }
          await this._ensure_transport_closed({
            reason: event.reason,
            code: event.code ?? 1000,
            detail: event.detail,
          });
          yield event;
          return;
        }
        if (this._state === "closing" || this._state === "closed") {
          continue;
        }
        yield event;
      }
    } catch (err) {
      if (err instanceof CancelledError) {
        this._close_reason = "cancelled";
        throw err;
      }
      this._state = "failed";
      this._close_reason = "error";
      const closeCode = this._transport_close_code(err);
      const closeDetail =
        this._transport_close_reason(err) ||
        (err instanceof Error ? err.message || err.name : String(err));
      const cls = this._error_policy.classify_transport_error(err, { close_code: closeCode });
      await this._ensure_transport_closed({
        reason: "error",
        code: closeCode ?? 1011,
        detail: closeDetail,
      });
      yield new RealtimeErrorEvent({
        message: closeDetail,
        category: cls.category,
        recoverable: cls.recoverable,
        action: cls.action,
        exc: err,
      });
      if (!this._ended_emitted) {
        this._ended_emitted = true;
        yield new RealtimeSessionEnded({
          reason: "error",
          code: closeCode,
          detail: closeDetail,
          clean: false,
        });
      }
      return;
    } finally {
      this._consuming_events = false;
    }

    if (!this._ended_emitted) {
      this._ended_emitted = true;
      const reason: RealtimeCloseReason = this._close_reason ?? "server_close";
      if (this._state !== "closed" && this._state !== "failed") {
        this._state = "closed";
      }
      await this._ensure_transport_closed({ reason, code: 1000, detail: "" });
      yield new RealtimeSessionEnded({ reason, clean: reason !== "error" });
    }
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<RealtimeOutputEvent> {
    return this.events();
  }

  protected abstract _open(): Promise<void>;
  protected abstract _send_event(event: RealtimeInputEvent): Promise<void>;
  protected abstract _iter_raw_events(): AsyncIterableIterator<RealtimeOutputEvent>;
  protected abstract _close(options: {
    reason: RealtimeCloseReason;
    code: number;
    detail: string;
  }): Promise<void>;
}

export abstract class RealtimeClient {
  protected readonly _provider: string;
  protected readonly _model: string;
  protected readonly _capabilities: RealtimeCapabilities;
  protected readonly _error_policy: RealtimeErrorPolicy;

  constructor(options: {
    provider: string;
    model: string;
    capabilities: RealtimeCapabilities;
    error_policy?: RealtimeErrorPolicy | null;
  }) {
    this._provider = options.provider;
    this._model = options.model;
    this._capabilities = options.capabilities;
    this._error_policy = options.error_policy ?? new RealtimeErrorPolicy();
  }

  get provider(): string {
    return this._provider;
  }
  get model(): string {
    return this._model;
  }
  get capabilities(): RealtimeCapabilities {
    return this._capabilities;
  }
  get error_policy(): RealtimeErrorPolicy {
    return this._error_policy;
  }

  abstract create_session(options?: {
    extra_headers?: Readonly<Record<string, string>> | null;
  }): RealtimeSession;

  async connect(
    config: RealtimeSessionConfig | null = null,
    options: {
      history_seed?: RealtimeHistorySeed | null;
      extra_headers?: Readonly<Record<string, string>> | null;
    } = {},
  ): Promise<RealtimeSession> {
    const session = this.create_session({ extra_headers: options.extra_headers ?? null });
    await session.open();
    try {
      if (options.history_seed) {
        await session.inject_history_seed(options.history_seed, { config });
      } else if (config !== null) {
        await session.update_session(config);
      }
    } catch (err) {
      if (err instanceof CancelledError) {
        await session.close({ reason: "cancelled" });
        throw err;
      }
      await session.close({ reason: "error" });
      throw err;
    }
    return session;
  }
}
