/**
 * Base abstractions for realtime model clients, live sessions, and injectable transports.
 *
 * Mirror of Python `flops_agent/realtime/client.py`.
 */
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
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

const _WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function _encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let headerLen = 2 + 4;
  if (len >= 126 && len <= 0xffff) {
    headerLen += 2;
  } else if (len > 0xffff) {
    headerLen += 8;
  }
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

class _Rfc6455WebSocket implements RealtimeWebSocket {
  private _socket: net.Socket;
  private _maxSize: number | null;
  private _frames = new AsyncQueue<string | null | Error>();
  private _buf: Buffer = Buffer.alloc(0);
  private _fragOpcode: number | null = null;
  private _fragChunks: Buffer[] = [];
  private _fragBytes = 0;
  private _readyState: 1 | 2 | 3 = 1; // 1=OPEN, 2=CLOSING, 3=CLOSED
  private _closeCode: number | null = null;
  private _closeReason = "";
  private _localCleanClose = false;
  private _eofDelivered = false;
  private _terminalQueued = false;

  constructor(socket: net.Socket, head: Buffer, maxSize: number | null) {
    this._socket = socket;
    this._maxSize = maxSize;

    socket.on("data", (chunk: Buffer) => {
      if (this._terminalQueued) return;
      this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);
      this._drainFrames();
    });

    socket.on("error", (err: Error) => {
      this._finishAbnormal(err, this._closeCode ?? 1006, err.message || "WebSocket socket error");
    });

    socket.on("close", () => {
      this._readyState = 3;
      if (this._terminalQueued) return;
      if (this._localCleanClose) {
        this._queueTerminal(null);
      } else {
        const code = this._closeCode ?? 1006;
        const reason = this._closeReason || "WebSocket connection closed abnormally";
        if (code === 1000 || code === 1001) {
          this._queueTerminal(null);
        } else {
          this._finishAbnormal(new Error(reason), code, reason);
        }
      }
    });

    if (head.length > 0) {
      this._buf = Buffer.from(head);
      this._drainFrames();
    }
  }

  private _queueTerminal(item: null | Error): void {
    if (this._terminalQueued) return;
    this._terminalQueued = true;
    this._readyState = 3;
    this._frames.put_nowait(item);
  }

  private _finishAbnormal(err: Error, code: number, reason: string): void {
    if (this._localCleanClose && (this._closeCode === 1000 || this._closeCode === 1001)) {
      this._queueTerminal(null);
      return;
    }
    this._closeCode = code;
    this._closeReason = reason;
    const tagged = err instanceof Error ? err : new Error(String(err));
    (tagged as unknown as Record<string, unknown>)["code"] = code;
    (tagged as unknown as Record<string, unknown>)["reason"] = reason;
    this._queueTerminal(tagged);
  }

  private _sendRawFrame(opcode: number, payload: Buffer): void {
    if (this._socket.destroyed) return;
    try {
      this._socket.write(_encodeClientFrame(opcode, payload));
    } catch {
      // ignore write on broken socket
    }
  }

  private _drainFrames(): void {
    while (this._buf.length >= 2 && !this._terminalQueued) {
      const b0 = this._buf[0]!;
      const b1 = this._buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        const bigLen = this._buf.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this._failMaxSize("WebSocket frame length overflow");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (this._maxSize !== null && payloadLen > this._maxSize) {
        this._failMaxSize(`WebSocket frame size ${payloadLen} exceeds max_size ${this._maxSize}`);
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this._buf.length < offset + maskLen + payloadLen) {
        return;
      }

      let payload = this._buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const maskKey = this._buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i]! ^ maskKey[i & 3]!;
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this._buf = this._buf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        // Close frame (RFC 6455 §5.5.1 & §7.4.1)
        if (payload.length === 1) {
          // 1-byte close payload is a protocol error (1002)
          if (this._readyState === 1) {
            this._readyState = 2;
            const errClose = Buffer.allocUnsafe(2);
            errClose.writeUInt16BE(1002, 0);
            this._sendRawFrame(0x8, errClose);
          }
          this._socket.destroy();
          this._finishAbnormal(
            new Error("Protocol error: 1-byte close frame"),
            1002,
            "protocol error",
          );
          return;
        }
        let code = 1005;
        let reason = "";
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString("utf8");
        }
        if (this._readyState === 1) {
          this._readyState = 2;
          const echo = payload.length >= 2 ? Buffer.allocUnsafe(2) : Buffer.alloc(0);
          if (echo.length === 2) {
            echo.writeUInt16BE(code, 0);
          }
          this._sendRawFrame(0x8, echo);
        }
        this._closeCode = code;
        this._closeReason = reason;
        this._socket.end();
        if (code === 1000 || code === 1001 || (code === 1005 && this._localCleanClose)) {
          this._queueTerminal(null);
        } else {
          this._finishAbnormal(
            new Error(reason || `WebSocket closed (${code})`),
            code,
            reason,
          );
        }
        return;
      }

      if (opcode === 0x9) {
        // Ping -> reply Pong
        this._sendRawFrame(0xa, payload);
        continue;
      }

      if (opcode === 0xa) {
        // Pong
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._frames.put_nowait(payload.toString("utf8"));
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
          this._fragBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (this._fragOpcode === null) {
          this._finishAbnormal(new Error("Unexpected continuation frame"), 1002, "protocol error");
          return;
        }
        this._fragBytes += payload.length;
        if (this._maxSize !== null && this._fragBytes > this._maxSize) {
          this._failMaxSize(
            `WebSocket message size ${this._fragBytes} exceeds max_size ${this._maxSize}`,
          );
          return;
        }
        this._fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragChunks);
          this._fragOpcode = null;
          this._fragChunks = [];
          this._fragBytes = 0;
          this._frames.put_nowait(full.toString("utf8"));
        }
      }
    }
  }

  private _failMaxSize(msg: string): void {
    const closePayload = Buffer.allocUnsafe(2);
    closePayload.writeUInt16BE(1009, 0);
    this._sendRawFrame(0x8, closePayload);
    this._socket.destroy();
    this._finishAbnormal(new Error(msg), 1009, "message too big");
  }

  async send_text(data: string): Promise<void> {
    if (this._readyState !== 1 || this._socket.destroyed) {
      throw new RealtimeSessionClosedError("WebSocket is not open");
    }
    const payload = Buffer.from(data, "utf8");
    const frame = _encodeClientFrame(0x1, payload);
    await new Promise<void>((resolve, reject) => {
      this._socket.write(frame, (err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async recv_text(): Promise<string | null> {
    if (this._eofDelivered) {
      return null;
    }
    const item = await this._frames.get();
    if (item instanceof Error) {
      this._eofDelivered = true;
      throw item;
    }
    if (item === null) {
      this._eofDelivered = true;
    }
    return item;
  }

  async close(code: number = 1000, reason: string = ""): Promise<void> {
    if (this._readyState === 3) {
      return;
    }
    if (code === 1000 || code === 1001) {
      this._localCleanClose = true;
    }
    if (this._closeCode === null) {
      this._closeCode = code;
      this._closeReason = reason;
    }
    if (this._readyState === 1) {
      this._readyState = 2;
      const reasonBuf = _truncateUtf8Bytes(reason, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this._sendRawFrame(0x8, payload);
      this._socket.end();
    }
    this._readyState = 3;
    this._queueTerminal(null);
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
    const parsed = new URL(url);
    const isSecure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    if (!isSecure && parsed.protocol !== "ws:" && parsed.protocol !== "http:") {
      throw new RealtimeError(`Unsupported WebSocket URL scheme: ${parsed.protocol}`);
    }
    const timeoutMs = Math.max(100, Math.round((options.timeout ?? 30.0) * 1000));
    const wsKey = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto
      .createHash("sha1")
      .update(wsKey + _WS_GUID)
      .digest("base64");

    const reqHeaders: Record<string, string> = {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Key": wsKey,
      "Sec-WebSocket-Version": "13",
    };
    if (options.subprotocols && options.subprotocols.length > 0) {
      reqHeaders["Sec-WebSocket-Protocol"] = options.subprotocols.join(", ");
    }
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        reqHeaders[k] = v;
      }
    }

    const rawHost = parsed.hostname;
    const hostname =
      rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    const reqOpts: http.RequestOptions = {
      protocol: isSecure ? "https:" : "http:",
      hostname,
      port: parsed.port ? Number(parsed.port) : isSecure ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: reqHeaders,
    };

    const transport = isSecure ? https : http;
    return await new Promise<RealtimeWebSocket>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const req = transport.request(reqOpts);
      const timer = setTimeout(() => {
        done(() => {
          req.destroy();
          reject(new RealtimeError(`WebSocket connect timed out after ${timeoutMs}ms`));
        });
      }, timeoutMs);
      timer.unref?.();

      req.on("upgrade", (res, socket, head) => {
        const accept = res.headers["sec-websocket-accept"];
        if (accept !== expectedAccept) {
          done(() => {
            socket.destroy();
            reject(new RealtimeError("Invalid Sec-WebSocket-Accept header during handshake"));
          });
          return;
        }
        done(() => {
          resolve(new _Rfc6455WebSocket(socket, head, this.max_size));
        });
      });

      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        done(() => {
          const err = new RealtimeError(`WebSocket upgrade rejected with HTTP ${status}`);
          (err as unknown as Record<string, unknown>)["status_code"] = status;
          reject(err);
        });
      });

      req.on("error", (err) => {
        done(() => reject(err));
      });

      req.end();
    });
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

function _truncateUtf8Bytes(str: string, maxBytes: number): Buffer {
  const full = Buffer.from(str, "utf8");
  if (full.length <= maxBytes) {
    return full;
  }
  let out = "";
  let bytes = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) {
      break;
    }
    out += ch;
    bytes += chBytes;
  }
  return Buffer.from(out, "utf8");
}

function _extractCleanLocalClose(exc: unknown): [number, string] | null {
  // Strictly inspect `exc` itself (matching Python `client.py:_extract_clean_local_close`),
  // so unrelated programming/decoder errors (e.g. TypeError without a close code) are NEVER
  // swallowed as clean local closes!
  const code = _extractExcCloseCode(exc);
  if (code === 1000 || code === 1001) {
    const reason = _extractExcCloseReason(exc);
    return [code, reason];
  }
  return null;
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
      const localClean = _extractCleanLocalClose(err);
      if (localClean !== null && (this._state === "closing" || this._state === "closed")) {
        const [cleanCode, cleanReason] = localClean;
        const reason: RealtimeCloseReason = this._close_reason ?? "client_close";
        await this._ensure_transport_closed({
          reason,
          code: cleanCode,
          detail: cleanReason,
        });
        if (this._state !== "closed") {
          this._state = "closed";
        }
        if (!this._ended_emitted) {
          this._ended_emitted = true;
          yield new RealtimeSessionEnded({
            reason,
            code: cleanCode,
            detail: cleanReason,
            clean: true,
          });
        }
        return;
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
