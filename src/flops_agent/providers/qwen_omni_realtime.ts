/**
 * Alibaba Cloud DashScope Qwen-Omni Realtime WebSocket client and session adapter.
 *
 * Mirror of Python `flops_agent/providers/qwen_omni_realtime.py`.
 */
import {
  OpenAIDialectDecoder,
  append_query_param,
  b64_encode,
  merge_headers,
} from "./_realtime_wire.js";
import {
  RealtimeClient,
  RealtimeError,
  RealtimeSession,
  RealtimeSessionStateError,
  type RealtimeTransportFactory,
  RealtimeUnsupportedOperationError,
  type RealtimeWebSocket,
  WebSocketsTransportFactory,
} from "../realtime/client.js";
import {
  AudioFormat,
  type OutputModality,
  RealtimeCapabilities,
  RealtimeErrorPolicy,
  RealtimeSessionConfig,
} from "../realtime/config.js";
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
  type RealtimeInputEvent,
  type RealtimeOutputEvent,
  RealtimeSessionEnded,
  ResponseCancelInput,
  ResponseCreateInput,
  SessionUpdateInput,
  ToolResultInput,
} from "../realtime/events.js";
import {
  type RealtimeHistoryItem,
  RealtimeHistoryMessage,
  RealtimeHistoryToolCall,
} from "../realtime/history.js";

export type QwenSessionSchemaMode = "flat" | "nested";
export type QwenToolSchemaMode = "nested" | "flat";

export const DEFAULT_QWEN_OMNI_REALTIME_URL = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime";
export const DEFAULT_QWEN_TRANSCRIPTION_MODEL = "gummy-realtime-v1";
export const QWEN_MAX_IMAGE_BASE64_BYTES = 256 * 1024;

function _normalize_qwen_modalities(modalities: ReadonlyArray<OutputModality>): string[] {
  if (modalities.length === 0 || modalities.includes("audio")) {
    return ["text", "audio"];
  }
  return ["text"];
}

function _normalize_qwen_output_audio_format(fmt: AudioFormat): [string, AudioFormat] {
  if ((fmt.encoding === "pcm16" || fmt.encoding === "pcm24") && fmt.sample_rate === 24000) {
    return ["pcm24", new AudioFormat("pcm24", 24000, fmt.channels)];
  }
  return [fmt.openai_beta_format(), fmt];
}

export function qwen_omni_realtime_capabilities(opts?: {
  enable_conversation_item_history?: boolean;
  enable_item_truncate?: boolean;
}): RealtimeCapabilities {
  const enable_history = opts?.enable_conversation_item_history ?? false;
  const enable_truncate = opts?.enable_item_truncate ?? false;
  return new RealtimeCapabilities({
    provider: "qwen_omni",
    protocol_mode: "qwen_omni_dashscope",
    supports_audio_input: true,
    supports_audio_output: true,
    supports_image_input: true,
    supports_history_image_item_create: false,
    supports_text_input: true,
    supports_tool_calling: true,
    supports_conversation_item_create: enable_history,
    supports_assistant_text_item_create: enable_history,
    supports_function_call_item_create: enable_history,
    supports_function_call_output_item_create: true,
    supports_assistant_audio_replay: false,
    supports_user_audio_replay_from_text_history: false,
    supports_response_cancel: true,
    supports_item_truncate: enable_truncate,
    supports_output_audio_clear: false,
    supports_simultaneous_text_and_audio_modality: true,
    preferred_history_injection: enable_history ? "conversation_items" : "instructions_context",
    notes: [
      "DashScope Qwen-Omni Realtime dialect; modalities normalize audio to ['text', 'audio'].",
      "input_image_buffer.append accepts JPEG <= 256KB base64 after audio frames begin.",
      "Historical assistant/function_call conversation.item.create and conversation.item.truncate " +
        "are disabled by default unless explicitly opted in after model-specific verification.",
      "Assistant raw audio cannot be replayed from text transcripts.",
    ],
  });
}

function _encode_qwen_turn_detection(cfg: RealtimeSessionConfig): Record<string, unknown> | null {
  const td = cfg.turn_detection;
  if (td === null || td.mode === "none") {
    return null;
  }
  const out: Record<string, unknown> = { type: td.mode };
  if (td.threshold !== null) {
    out["threshold"] = td.threshold;
  }
  if (td.prefix_padding_ms !== null) {
    out["prefix_padding_ms"] = td.prefix_padding_ms;
  }
  if (td.silence_duration_ms !== null) {
    out["silence_duration_ms"] = td.silence_duration_ms;
  }
  return out;
}

export function encode_qwen_session_update(
  cfg: RealtimeSessionConfig,
  opts?: {
    session_schema?: QwenSessionSchemaMode;
    tool_schema?: QwenToolSchemaMode;
    default_transcription_model?: string | null;
    event_id?: string | null;
  },
): Record<string, unknown> {
  const session_schema = opts?.session_schema ?? "flat";
  const tool_schema = opts?.tool_schema ?? "nested";
  const default_transcription_model =
    opts?.default_transcription_model === undefined
      ? DEFAULT_QWEN_TRANSCRIPTION_MODEL
      : opts.default_transcription_model;

  const modalities = _normalize_qwen_modalities(cfg.output_modalities);
  const session: Record<string, unknown> = { modalities };
  if (cfg.instructions) {
    session["instructions"] = cfg.instructions;
  }

  if (session_schema === "nested") {
    const in_fmt = cfg.input_audio_format;
    const out_fmt = cfg.output_audio_format;
    const audio_input: Record<string, unknown> = {
      format: {
        type: in_fmt.encoding === "pcm16" || in_fmt.encoding === "pcm24" ? "pcm" : in_fmt.encoding,
        sample_rate: in_fmt.sample_rate,
        sample_format: "s16le",
        channels: in_fmt.channels,
      },
    };
    const audio_output: Record<string, unknown> = {
      format: {
        type:
          out_fmt.encoding === "pcm16" || out_fmt.encoding === "pcm24" ? "pcm" : out_fmt.encoding,
        sample_rate: out_fmt.sample_rate,
      },
    };
    if (cfg.voice) {
      audio_output["voice"] = cfg.voice;
    }
    session["audio"] = { input: audio_input, output: audio_output };
  } else {
    if (cfg.voice) {
      session["voice"] = cfg.voice;
    }
    session["input_audio_format"] = cfg.input_audio_format.openai_beta_format();
    const [out_wire] = _normalize_qwen_output_audio_format(cfg.output_audio_format);
    session["output_audio_format"] = out_wire;
  }

  if (!cfg.transcription.enabled) {
    session["input_audio_transcription"] = null;
  } else {
    const tr_model = cfg.transcription.model || default_transcription_model;
    if (tr_model) {
      const tr: Record<string, unknown> = { model: tr_model };
      if (cfg.transcription.language) {
        tr["language"] = cfg.transcription.language;
      }
      session["input_audio_transcription"] = tr;
    }
  }

  session["turn_detection"] = _encode_qwen_turn_detection(cfg);

  if (cfg.tools !== null) {
    if (tool_schema === "nested") {
      session["tools"] = cfg.tools.map((t) => t.to_nested_schema());
    } else {
      session["tools"] = cfg.tools.map((t) => t.to_realtime_schema());
    }
    if (cfg.tools.length > 0) {
      session["tool_choice"] = cfg.tool_choice;
    }
  }
  if (cfg.temperature !== null) {
    session["temperature"] = cfg.temperature;
  }
  if (cfg.max_output_tokens !== null) {
    session["max_response_output_tokens"] = cfg.max_output_tokens;
  }
  if (cfg.extra_session_fields) {
    Object.assign(session, cfg.extra_session_fields);
  }

  const frame: Record<string, unknown> = { type: "session.update", session };
  if (opts?.event_id) {
    frame["event_id"] = opts.event_id;
  }
  return frame;
}

export function encode_qwen_history_item(
  item: RealtimeHistoryItem,
  opts?: { previous_item_id?: string | null; event_id?: string | null },
): Record<string, unknown> {
  let wire_item: Record<string, unknown>;
  if (item instanceof RealtimeHistoryMessage) {
    const content_type = item.role === "assistant" ? "text" : "input_text";
    let body = item.text;
    if (item.images.length > 0) {
      const img_note = `[${item.images.length} image(s) omitted in Qwen item replay]`;
      body = `${body}\n${img_note}`.trim();
    }
    wire_item = {
      type: "message",
      role: item.role,
      content: [{ type: content_type, text: body }],
    };
  } else if (item instanceof RealtimeHistoryToolCall) {
    wire_item = {
      type: "function_call",
      call_id: item.call_id,
      name: item.name,
      arguments: item.arguments,
    };
  } else {
    wire_item = {
      type: "function_call_output",
      call_id: item.call_id,
      output: item.output,
    };
  }
  const frame: Record<string, unknown> = { type: "conversation.item.create", item: wire_item };
  if (opts?.previous_item_id) {
    frame["previous_item_id"] = opts.previous_item_id;
  }
  if (opts?.event_id) {
    frame["event_id"] = opts.event_id;
  }
  return frame;
}

export interface QwenOmniRealtimeSessionOptions {
  url: string;
  model: string;
  session_schema: QwenSessionSchemaMode;
  tool_schema: QwenToolSchemaMode;
  default_transcription_model: string | null;
  require_audio_before_image: boolean;
  max_image_b64_bytes: number;
  headers: Readonly<Record<string, string>>;
  transport: RealtimeTransportFactory;
  timeout: number;
  capabilities: RealtimeCapabilities;
  error_policy: RealtimeErrorPolicy;
}

export class QwenOmniRealtimeSession extends RealtimeSession {
  private readonly _url: string;
  private readonly _session_schema: QwenSessionSchemaMode;
  private readonly _tool_schema: QwenToolSchemaMode;
  private readonly _default_transcription_model: string | null;
  private readonly _require_audio_before_image: boolean;
  private readonly _max_image_b64_bytes: number;
  private _has_sent_audio = false;
  private readonly _headers: Record<string, string>;
  private readonly _transport: RealtimeTransportFactory;
  private readonly _timeout: number;
  private _ws: RealtimeWebSocket | null = null;
  private readonly _decoder: OpenAIDialectDecoder;

  constructor(opts: QwenOmniRealtimeSessionOptions) {
    super({
      provider: "qwen_omni",
      model: opts.model,
      capabilities: opts.capabilities,
      error_policy: opts.error_policy,
    });
    this._url = opts.url;
    this._session_schema = opts.session_schema;
    this._tool_schema = opts.tool_schema;
    this._default_transcription_model = opts.default_transcription_model;
    this._require_audio_before_image = opts.require_audio_before_image;
    this._max_image_b64_bytes = opts.max_image_b64_bytes;
    this._headers = { ...opts.headers };
    this._transport = opts.transport;
    this._timeout = opts.timeout;
    this._decoder = new OpenAIDialectDecoder({
      provider: "qwen_omni",
      model: opts.model,
      capabilities: opts.capabilities,
      error_policy: opts.error_policy,
      output_audio_format: new AudioFormat("pcm24", 24000, 1),
    });
  }

  protected override _transport_close_code(exc?: unknown): number | null {
    const code = super._transport_close_code(exc);
    if (code !== null) {
      return code;
    }
    return this._ws ? this._ws.close_code : null;
  }

  protected override _transport_close_reason(exc?: unknown): string {
    const reason = super._transport_close_reason(exc);
    if (reason) {
      return reason;
    }
    return this._ws ? this._ws.close_reason : "";
  }

  protected override async _open(): Promise<void> {
    this._ws = await this._transport.connect(this._url, {
      headers: this._headers,
      timeout: this._timeout,
    });
  }

  private async _send_json(payload: Record<string, unknown>): Promise<void> {
    if (!this._ws) {
      throw new Error("WebSocket is not open");
    }
    await this._ws.send_text(JSON.stringify(payload));
  }

  protected override async _send_event(event: RealtimeInputEvent): Promise<void> {
    if (event instanceof SessionUpdateInput) {
      const [, norm_fmt] = _normalize_qwen_output_audio_format(event.config.output_audio_format);
      this._decoder.set_output_audio_format(norm_fmt);
      await this._send_json(
        encode_qwen_session_update(event.config, {
          session_schema: this._session_schema,
          tool_schema: this._tool_schema,
          default_transcription_model: this._default_transcription_model,
          event_id: event.event_id,
        }),
      );
      return;
    }

    if (event instanceof InputAudioAppend) {
      const frame: Record<string, unknown> = {
        type: "input_audio_buffer.append",
        audio: b64_encode(event.audio),
      };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      this._has_sent_audio = true;
      return;
    }

    if (event instanceof InputAudioCommit) {
      const frame: Record<string, unknown> = { type: "input_audio_buffer.commit" };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      return;
    }

    if (event instanceof InputAudioClear) {
      const frame: Record<string, unknown> = { type: "input_audio_buffer.clear" };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      return;
    }

    if (event instanceof InputImageAppend) {
      const mt = event.mime_type.toLowerCase();
      if (mt !== "image/jpeg" && mt !== "image/jpg") {
        throw new RealtimeUnsupportedOperationError(
          `DashScope Qwen-Omni input_image_buffer.append requires JPEG images, got ${JSON.stringify(event.mime_type)}`,
        );
      }
      if (this._require_audio_before_image && !this._has_sent_audio) {
        throw new RealtimeSessionStateError(
          "DashScope Qwen-Omni requires sending audio via input_audio_buffer.append " +
            "before sending image frames (set require_audio_before_image=false to bypass).",
        );
      }
      const encoded_img = b64_encode(event.image);
      if (this._max_image_b64_bytes > 0 && encoded_img.length > this._max_image_b64_bytes) {
        throw new RealtimeError(
          `Qwen-Omni image base64 payload (${encoded_img.length} bytes) exceeds limit (${this._max_image_b64_bytes} bytes).`,
        );
      }
      const frame: Record<string, unknown> = {
        type: "input_image_buffer.append",
        image: encoded_img,
      };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      return;
    }

    if (event instanceof InputTextMessage) {
      const item: Record<string, unknown> = {
        type: "message",
        role: event.role,
        content: [{ type: "input_text", text: event.text }],
      };
      if (event.item_id) {
        item["id"] = event.item_id;
      }
      const frame: Record<string, unknown> = { type: "conversation.item.create", item };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      if (event.trigger_response) {
        await this._send_json({ type: "response.create" });
      }
      return;
    }

    if (event instanceof HistoryItemInject) {
      await this._send_json(
        encode_qwen_history_item(event.item, {
          previous_item_id: event.previous_item_id,
          event_id: event.event_id,
        }),
      );
      return;
    }

    if (event instanceof ToolResultInput) {
      const item: Record<string, unknown> = {
        type: "function_call_output",
        call_id: event.call_id,
        output: event.output,
      };
      if (event.item_id) {
        item["id"] = event.item_id;
      }
      const frame: Record<string, unknown> = { type: "conversation.item.create", item };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      if (event.trigger_response) {
        await this._send_json({ type: "response.create" });
      }
      return;
    }

    if (event instanceof ResponseCreateInput) {
      const resp: Record<string, unknown> = {};
      if (event.instructions !== null) {
        resp["instructions"] = event.instructions;
      }
      if (event.modalities !== null) {
        resp["modalities"] = _normalize_qwen_modalities(event.modalities);
      }
      if (event.metadata !== null) {
        resp["metadata"] = { ...event.metadata };
      }
      const frame: Record<string, unknown> = { type: "response.create" };
      if (Object.keys(resp).length > 0) {
        frame["response"] = resp;
      }
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      return;
    }

    if (event instanceof ResponseCancelInput) {
      const frame: Record<string, unknown> = { type: "response.cancel" };
      if (event.response_id) {
        frame["response_id"] = event.response_id;
      }
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      return;
    }

    if (event instanceof AssistantAudioTruncateInput) {
      const frame: Record<string, unknown> = {
        type: "conversation.item.truncate",
        item_id: event.item_id,
        content_index: event.content_index,
        audio_end_ms: event.audio_end_ms,
      };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      return;
    }

    if (event instanceof OutputAudioClearInput) {
      const frame: Record<string, unknown> = { type: "output_audio_buffer.clear" };
      if (event.event_id) {
        frame["event_id"] = event.event_id;
      }
      await this._send_json(frame);
      return;
    }

    const raw_payload: Record<string, unknown> = { ...(event.payload as Record<string, unknown>) };
    if (!("type" in raw_payload)) {
      raw_payload["type"] = event.event_type;
    }
    await this._send_json(raw_payload);
  }

  protected override async *_iter_raw_events(): AsyncIterableIterator<RealtimeOutputEvent> {
    if (!this._ws) {
      return;
    }
    while (true) {
      const raw_text = await this._ws.recv_text();
      if (raw_text === null) {
        const code = this._ws.close_code;
        const reason_str = this._ws.close_reason;
        const close_reason: RealtimeCloseReason =
          this._close_reason !== null
            ? this._close_reason
            : code === null || code === 1000 || code === 1001
              ? "server_close"
              : "error";
        yield new RealtimeSessionEnded({
          reason: close_reason,
          code,
          detail: reason_str,
          clean: code === null || code === 1000 || code === 1001,
        });
        return;
      }
      for (const out_ev of this._decoder.decode_frame(raw_text, {
        seeded_call_ids: this._seeded_call_ids,
      })) {
        yield out_ev;
      }
    }
  }

  protected override async _close(opts: {
    reason: RealtimeCloseReason;
    code: number;
    detail: string;
  }): Promise<void> {
    if (this._ws !== null) {
      await this._ws.close(opts.code, opts.detail || opts.reason);
    }
  }
}

export interface QwenOmniRealtimeClientOptions {
  model?: string;
  api_key?: string | null;
  base_url?: string;
  session_schema?: QwenSessionSchemaMode;
  tool_schema?: QwenToolSchemaMode;
  default_transcription_model?: string | null;
  require_audio_before_image?: boolean;
  max_image_b64_bytes?: number;
  enable_conversation_item_history?: boolean;
  enable_item_truncate?: boolean;
  headers?: Readonly<Record<string, string>> | null;
  transport?: RealtimeTransportFactory | null;
  timeout?: number;
  error_policy?: RealtimeErrorPolicy | null;
  capabilities_override?: RealtimeCapabilities | null;
}

export class QwenOmniRealtimeClient extends RealtimeClient {
  private readonly _api_key: string | null;
  private readonly _base_url: string;
  private readonly _session_schema: QwenSessionSchemaMode;
  private readonly _tool_schema: QwenToolSchemaMode;
  private readonly _default_transcription_model: string | null;
  private readonly _require_audio_before_image: boolean;
  private readonly _max_image_b64_bytes: number;
  private readonly _headers: Record<string, string>;
  private readonly _transport: RealtimeTransportFactory;
  private readonly _timeout: number;

  constructor(opts: QwenOmniRealtimeClientOptions = {}) {
    const caps =
      opts.capabilities_override ??
      qwen_omni_realtime_capabilities({
        enable_conversation_item_history: opts.enable_conversation_item_history ?? false,
        enable_item_truncate: opts.enable_item_truncate ?? false,
      });
    super({
      provider: "qwen_omni",
      model: opts.model ?? "qwen3-omni-flash-realtime",
      capabilities: caps,
      error_policy: opts.error_policy ?? null,
    });
    this._api_key = opts.api_key ?? null;
    this._base_url = opts.base_url ?? DEFAULT_QWEN_OMNI_REALTIME_URL;
    this._session_schema = opts.session_schema ?? "flat";
    this._tool_schema = opts.tool_schema ?? "nested";
    this._default_transcription_model =
      opts.default_transcription_model === undefined
        ? DEFAULT_QWEN_TRANSCRIPTION_MODEL
        : opts.default_transcription_model;
    this._require_audio_before_image = opts.require_audio_before_image ?? true;
    this._max_image_b64_bytes = opts.max_image_b64_bytes ?? QWEN_MAX_IMAGE_BASE64_BYTES;
    this._headers = opts.headers ? { ...opts.headers } : {};
    this._transport = opts.transport ?? new WebSocketsTransportFactory();
    this._timeout = opts.timeout ?? 30.0;
  }

  get session_schema(): QwenSessionSchemaMode {
    return this._session_schema;
  }

  get tool_schema(): QwenToolSchemaMode {
    return this._tool_schema;
  }

  get url(): string {
    return append_query_param(this._base_url, "model", this.model);
  }

  override create_session(opts?: {
    extra_headers?: Readonly<Record<string, string>> | null;
  }): QwenOmniRealtimeSession {
    const merged = merge_headers({
      api_key: this._api_key,
      base_headers: this._headers,
      extra_headers: opts?.extra_headers ?? null,
    });
    return new QwenOmniRealtimeSession({
      url: this.url,
      model: this.model,
      session_schema: this._session_schema,
      tool_schema: this._tool_schema,
      default_transcription_model: this._default_transcription_model,
      require_audio_before_image: this._require_audio_before_image,
      max_image_b64_bytes: this._max_image_b64_bytes,
      headers: merged,
      transport: this._transport,
      timeout: this._timeout,
      capabilities: this.capabilities,
      error_policy: this.error_policy,
    });
  }
}
