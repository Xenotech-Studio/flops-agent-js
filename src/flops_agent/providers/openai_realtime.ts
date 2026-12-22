/**
 * OpenAI Realtime API WebSocket client and session adapter (GA and Beta modes).
 *
 * Mirror of Python `flops_agent/providers/openai_realtime.py`.
 */
import {
  OpenAIDialectDecoder,
  append_query_param,
  b64_encode,
  merge_headers,
} from "./_realtime_wire.js";
import {
  RealtimeClient,
  RealtimeSession,
  type RealtimeTransportFactory,
  type RealtimeWebSocket,
  WebSocketsTransportFactory,
} from "../realtime/client.js";
import {
  AudioFormat,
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

export type OpenAIRealtimeAPIMode = "ga" | "beta";

export const DEFAULT_OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";

export function openai_realtime_capabilities(
  api_mode: OpenAIRealtimeAPIMode = "ga",
): RealtimeCapabilities {
  if (api_mode === "beta") {
    return new RealtimeCapabilities({
      provider: "openai",
      protocol_mode: "openai_beta",
      supports_audio_input: true,
      supports_audio_output: true,
      supports_image_input: false,
      supports_history_image_item_create: false,
      supports_text_input: true,
      supports_tool_calling: true,
      supports_conversation_item_create: true,
      supports_assistant_text_item_create: true,
      supports_function_call_item_create: true,
      supports_function_call_output_item_create: true,
      supports_assistant_audio_replay: false,
      supports_user_audio_replay_from_text_history: false,
      supports_response_cancel: true,
      supports_item_truncate: true,
      supports_output_audio_clear: false,
      supports_simultaneous_text_and_audio_modality: true,
      preferred_history_injection: "conversation_items",
      notes: [
        "Uses OpenAI-Beta: realtime=v1 wire schema.",
        "Assistant raw audio cannot be injected via conversation.item.create.",
        "Inline input_image history blocks are not supported in Beta mode.",
      ],
    });
  }
  return new RealtimeCapabilities({
    provider: "openai",
    protocol_mode: "openai_ga",
    supports_audio_input: true,
    supports_audio_output: true,
    supports_image_input: true,
    supports_history_image_item_create: true,
    supports_text_input: true,
    supports_tool_calling: true,
    supports_conversation_item_create: true,
    supports_assistant_text_item_create: true,
    supports_function_call_item_create: true,
    supports_function_call_output_item_create: true,
    supports_assistant_audio_replay: false,
    supports_user_audio_replay_from_text_history: false,
    supports_response_cancel: true,
    supports_item_truncate: true,
    supports_output_audio_clear: false,
    supports_simultaneous_text_and_audio_modality: false,
    preferred_history_injection: "conversation_items",
    notes: [
      "Uses OpenAI Realtime GA wire schema (session.type='realtime').",
      "GA output_modalities accepts ['audio'] (audio + transcript) or ['text'], not both simultaneously.",
      "GA RealtimeSessionCreateRequestParam does not accept top-level temperature.",
      "Assistant raw audio cannot be injected via conversation.item.create.",
    ],
  });
}

function _encode_turn_detection(cfg: RealtimeSessionConfig): Record<string, unknown> | null {
  const td = cfg.turn_detection;
  if (td === null || td.mode === "none") {
    return null;
  }
  const out: Record<string, unknown> = { type: td.mode };
  if (td.mode === "server_vad") {
    if (td.threshold !== null) {
      out["threshold"] = td.threshold;
    }
    if (td.prefix_padding_ms !== null) {
      out["prefix_padding_ms"] = td.prefix_padding_ms;
    }
    if (td.silence_duration_ms !== null) {
      out["silence_duration_ms"] = td.silence_duration_ms;
    }
  } else if (td.eagerness !== null) {
    out["eagerness"] = td.eagerness;
  }
  out["create_response"] = td.create_response;
  out["interrupt_response"] = td.interrupt_response;
  return out;
}

export function encode_openai_session_update(
  cfg: RealtimeSessionConfig,
  opts?: { api_mode?: OpenAIRealtimeAPIMode; event_id?: string | null },
): Record<string, unknown> {
  const api_mode = opts?.api_mode ?? "ga";
  const session: Record<string, unknown> = {};
  if (api_mode === "ga") {
    session["type"] = "realtime";
    if (cfg.instructions) {
      session["instructions"] = cfg.instructions;
    }
    if (cfg.output_modalities.includes("audio")) {
      session["output_modalities"] = ["audio"];
    } else if (cfg.output_modalities.includes("text")) {
      session["output_modalities"] = ["text"];
    }

    const audio_input: Record<string, unknown> = {
      format: cfg.input_audio_format.openai_ga_format(),
      turn_detection: _encode_turn_detection(cfg),
    };
    if (cfg.transcription.enabled) {
      const tr: Record<string, unknown> = {
        model: cfg.transcription.model || "gpt-4o-mini-transcribe",
      };
      if (cfg.transcription.language) {
        tr["language"] = cfg.transcription.language;
      }
      if (cfg.transcription.prompt) {
        tr["prompt"] = cfg.transcription.prompt;
      }
      audio_input["transcription"] = tr;
    } else {
      audio_input["transcription"] = null;
    }

    const audio_output: Record<string, unknown> = {
      format: cfg.output_audio_format.openai_ga_format(),
    };
    if (cfg.voice) {
      audio_output["voice"] = cfg.voice;
    }
    session["audio"] = { input: audio_input, output: audio_output };

    if (cfg.tools !== null) {
      session["tools"] = cfg.tools.map((t) => t.to_realtime_schema());
      if (cfg.tools.length > 0) {
        session["tool_choice"] = cfg.tool_choice;
      }
    }
    if (cfg.max_output_tokens !== null) {
      session["max_output_tokens"] = cfg.max_output_tokens;
    }
  } else {
    session["modalities"] =
      cfg.output_modalities.length > 0 ? [...cfg.output_modalities] : ["text", "audio"];
    if (cfg.instructions) {
      session["instructions"] = cfg.instructions;
    }
    if (cfg.voice) {
      session["voice"] = cfg.voice;
    }
    session["input_audio_format"] = cfg.input_audio_format.openai_beta_format();
    session["output_audio_format"] = cfg.output_audio_format.openai_beta_format();
    if (cfg.transcription.enabled) {
      const tr: Record<string, unknown> = {
        model: cfg.transcription.model || "whisper-1",
      };
      if (cfg.transcription.language) {
        tr["language"] = cfg.transcription.language;
      }
      if (cfg.transcription.prompt) {
        tr["prompt"] = cfg.transcription.prompt;
      }
      session["input_audio_transcription"] = tr;
    } else {
      session["input_audio_transcription"] = null;
    }
    session["turn_detection"] = _encode_turn_detection(cfg);
    if (cfg.tools !== null) {
      session["tools"] = cfg.tools.map((t) => t.to_realtime_schema());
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

export function encode_openai_history_item(
  item: RealtimeHistoryItem,
  opts?: {
    api_mode?: OpenAIRealtimeAPIMode;
    previous_item_id?: string | null;
    event_id?: string | null;
  },
): Record<string, unknown> {
  const api_mode = opts?.api_mode ?? "ga";
  let wire_item: Record<string, unknown>;
  if (item instanceof RealtimeHistoryMessage) {
    const parts: Record<string, unknown>[] = [];
    if (item.role === "assistant") {
      const text_type = api_mode === "ga" ? "output_text" : "text";
      if (item.text) {
        parts.push({ type: text_type, text: item.text });
      }
    } else {
      let body_text = item.text;
      if (item.role === "user" && item.images.length > 0 && api_mode !== "ga") {
        const img_note = `[${item.images.length} image(s) omitted in OpenAI Beta replay]`;
        body_text = `${body_text}\n${img_note}`.trim();
      }
      if (body_text) {
        parts.push({ type: "input_text", text: body_text });
      }
      if (item.role === "user" && api_mode === "ga") {
        for (const img_uri of item.images) {
          parts.push({ type: "input_image", image_url: img_uri, detail: "auto" });
        }
      }
    }
    const fallback_type =
      item.role === "assistant" && api_mode === "ga"
        ? "output_text"
        : item.role === "assistant"
          ? "text"
          : "input_text";
    wire_item = {
      type: "message",
      role: item.role,
      content: parts.length > 0 ? parts : [{ type: fallback_type, text: "" }],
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

export interface OpenAIRealtimeSessionOptions {
  url: string;
  model: string;
  api_mode: OpenAIRealtimeAPIMode;
  headers: Readonly<Record<string, string>>;
  transport: RealtimeTransportFactory;
  timeout: number;
  capabilities: RealtimeCapabilities;
  error_policy: RealtimeErrorPolicy;
}

export class OpenAIRealtimeSession extends RealtimeSession {
  private readonly _url: string;
  private readonly _api_mode: OpenAIRealtimeAPIMode;
  private readonly _headers: Record<string, string>;
  private readonly _transport: RealtimeTransportFactory;
  private readonly _timeout: number;
  private _ws: RealtimeWebSocket | null = null;
  private readonly _decoder: OpenAIDialectDecoder;

  constructor(opts: OpenAIRealtimeSessionOptions) {
    super({
      provider: "openai",
      model: opts.model,
      capabilities: opts.capabilities,
      error_policy: opts.error_policy,
    });
    this._url = opts.url;
    this._api_mode = opts.api_mode;
    this._headers = { ...opts.headers };
    this._transport = opts.transport;
    this._timeout = opts.timeout;
    this._decoder = new OpenAIDialectDecoder({
      provider: "openai",
      model: opts.model,
      capabilities: opts.capabilities,
      error_policy: opts.error_policy,
      output_audio_format: new AudioFormat("pcm16", 24000, 1),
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
      this._decoder.set_output_audio_format(event.config.output_audio_format);
      await this._send_json(
        encode_openai_session_update(event.config, {
          api_mode: this._api_mode,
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
      const data_uri = `data:${event.mime_type};base64,${b64_encode(event.image)}`;
      const frame: Record<string, unknown> = {
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: data_uri, detail: event.detail }],
        },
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
        encode_openai_history_item(event.item, {
          api_mode: this._api_mode,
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
        if (this._api_mode === "ga") {
          resp["output_modalities"] = event.modalities.includes("audio") ? ["audio"] : ["text"];
        } else {
          resp["modalities"] = [...event.modalities];
        }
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

export interface OpenAIRealtimeClientOptions {
  model?: string;
  api_key?: string | null;
  base_url?: string;
  api_mode?: OpenAIRealtimeAPIMode;
  headers?: Readonly<Record<string, string>> | null;
  transport?: RealtimeTransportFactory | null;
  timeout?: number;
  error_policy?: RealtimeErrorPolicy | null;
  capabilities_override?: RealtimeCapabilities | null;
}

export class OpenAIRealtimeClient extends RealtimeClient {
  private readonly _api_key: string | null;
  private readonly _base_url: string;
  private readonly _api_mode: OpenAIRealtimeAPIMode;
  private readonly _headers: Record<string, string>;
  private readonly _transport: RealtimeTransportFactory;
  private readonly _timeout: number;

  constructor(opts: OpenAIRealtimeClientOptions = {}) {
    const api_mode = opts.api_mode ?? "ga";
    const caps = opts.capabilities_override ?? openai_realtime_capabilities(api_mode);
    super({
      provider: "openai",
      model: opts.model ?? "gpt-realtime",
      capabilities: caps,
      error_policy: opts.error_policy ?? null,
    });
    this._api_key = opts.api_key ?? null;
    this._base_url = opts.base_url ?? DEFAULT_OPENAI_REALTIME_URL;
    this._api_mode = api_mode;
    this._headers = opts.headers ? { ...opts.headers } : {};
    this._transport = opts.transport ?? new WebSocketsTransportFactory();
    this._timeout = opts.timeout ?? 30.0;
  }

  get api_mode(): OpenAIRealtimeAPIMode {
    return this._api_mode;
  }

  get url(): string {
    return append_query_param(this._base_url, "model", this.model);
  }

  override create_session(opts?: {
    extra_headers?: Readonly<Record<string, string>> | null;
  }): OpenAIRealtimeSession {
    const proto_headers = this._api_mode === "beta" ? { "OpenAI-Beta": "realtime=v1" } : null;
    const merged = merge_headers({
      api_key: this._api_key,
      base_headers: this._headers,
      extra_headers: opts?.extra_headers ?? null,
      protocol_headers: proto_headers,
    });
    return new OpenAIRealtimeSession({
      url: this.url,
      model: this.model,
      api_mode: this._api_mode,
      headers: merged,
      transport: this._transport,
      timeout: this._timeout,
      capabilities: this.capabilities,
      error_policy: this.error_policy,
    });
  }
}
