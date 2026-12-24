/**
 * Shared wire helpers for OpenAI-Realtime dialect WebSocket adapters.
 *
 * Mirror of Python `flops_agent/providers/_realtime_wire.py`.
 */
import type { JSONMapping } from "../entities/contracts.js";
import {
  AudioFormat,
  RealtimeCapabilities,
  RealtimeErrorPolicy,
} from "../realtime/config.js";
import {
  AssistantAudioDelta,
  AssistantAudioDone,
  AssistantTextDelta,
  AssistantTextDone,
  AssistantTranscriptDelta,
  AssistantTranscriptDone,
  ConversationItemTruncated,
  InputAudioCommitted,
  ProviderRawOutput,
  RealtimeErrorEvent,
  type RealtimeOutputEvent,
  RealtimeSessionStarted,
  RealtimeSessionUpdated,
  RealtimeToolCallDelta,
  RealtimeToolCallRequested,
  ResponseDone,
  ResponseStarted,
  UserSpeechStarted,
  UserSpeechStopped,
  UserTranscriptDelta,
  UserTranscriptDone,
  UserTranscriptFailed,
} from "../realtime/events.js";

export function append_query_param(url: string, key: string, value: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set(key, value);
  return parsed.toString();
}

export function as_dict(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function as_str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function as_int(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  return null;
}

export function b64_encode(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
}

const _B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function b64_decode(data: string): Uint8Array {
  if (!data) {
    return new Uint8Array(0);
  }
  const cleaned = data.replace(/\s+/g, "");
  if (cleaned.length % 4 !== 0 || !_B64_RE.test(cleaned)) {
    throw new Error("Invalid base64 payload");
  }
  const buf = Buffer.from(cleaned, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export interface OpenAIDialectDecoderOptions {
  provider: string;
  model: string;
  capabilities: RealtimeCapabilities;
  error_policy: RealtimeErrorPolicy;
  output_audio_format: AudioFormat;
}

export class OpenAIDialectDecoder {
  private readonly _provider: string;
  private readonly _model: string;
  private readonly _capabilities: RealtimeCapabilities;
  private readonly _error_policy: RealtimeErrorPolicy;
  private _output_audio_format: AudioFormat;
  private _call_names = new Map<string, string>();
  private _call_arg_buffers = new Map<string, string[]>();
  private _pending_done_args = new Map<string, string>();
  private _emitted_call_ids = new Set<string>();

  constructor(opts: OpenAIDialectDecoderOptions) {
    this._provider = opts.provider;
    this._model = opts.model;
    this._capabilities = opts.capabilities;
    this._error_policy = opts.error_policy;
    this._output_audio_format = opts.output_audio_format;
  }

  set_output_audio_format(fmt: AudioFormat): void {
    this._output_audio_format = fmt;
  }

  decode_frame(raw_text: string, opts: { seeded_call_ids: ReadonlySet<string> }): RealtimeOutputEvent[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw_text);
    } catch (exc) {
      return [
        new RealtimeErrorEvent({
          message: `Malformed JSON frame from ${this._provider}: ${exc}`,
          category: "protocol_error",
          recoverable: true,
          action: "warn",
          exc,
        }),
      ];
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [
        new RealtimeErrorEvent({
          message: `Expected JSON object frame from ${this._provider}, got ${Array.isArray(parsed) ? "array" : typeof parsed}`,
          category: "protocol_error",
          recoverable: true,
          action: "warn",
        }),
      ];
    }
    return this.decode_object(parsed as Record<string, unknown>, opts);
  }

  decode_object(
    obj: Record<string, unknown>,
    opts: { seeded_call_ids: ReadonlySet<string> },
  ): RealtimeOutputEvent[] {
    const seeded_call_ids = opts.seeded_call_ids;
    const ev_type = as_str(obj["type"]) ?? "";
    const raw_mapping = obj as JSONMapping;

    if (ev_type === "session.created") {
      const sess = as_dict(obj["session"]);
      return [
        new RealtimeSessionStarted({
          provider: this._provider,
          model: as_str(sess["model"]) || this._model,
          session_id: as_str(sess["id"]),
          capabilities: this._capabilities,
          raw_session: Object.keys(sess).length > 0 ? (sess as JSONMapping) : null,
        }),
      ];
    }

    if (ev_type === "session.updated") {
      const sess = as_dict(obj["session"]);
      return [
        new RealtimeSessionUpdated({
          session_id: as_str(sess["id"]),
          raw_session: Object.keys(sess).length > 0 ? (sess as JSONMapping) : null,
        }),
      ];
    }

    if (ev_type === "input_audio_buffer.speech_started") {
      return [
        new UserSpeechStarted({
          item_id: as_str(obj["item_id"]),
          audio_start_ms: as_int(obj["audio_start_ms"]),
        }),
      ];
    }

    if (ev_type === "input_audio_buffer.speech_stopped") {
      return [
        new UserSpeechStopped({
          item_id: as_str(obj["item_id"]),
          audio_end_ms: as_int(obj["audio_end_ms"]),
        }),
      ];
    }

    if (ev_type === "input_audio_buffer.committed") {
      return [
        new InputAudioCommitted({
          item_id: as_str(obj["item_id"]),
          previous_item_id: as_str(obj["previous_item_id"]),
        }),
      ];
    }

    if (ev_type === "conversation.item.input_audio_transcription.delta") {
      return [
        new UserTranscriptDelta({
          delta: as_str(obj["delta"]) ?? "",
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
        }),
      ];
    }

    if (ev_type === "conversation.item.input_audio_transcription.completed") {
      return [
        new UserTranscriptDone({
          transcript: as_str(obj["transcript"]) ?? "",
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
          fidelity: "provider_asr",
        }),
      ];
    }

    if (ev_type === "conversation.item.input_audio_transcription.failed") {
      const err = as_dict(obj["error"]);
      return [
        new UserTranscriptFailed({
          item_id: as_str(obj["item_id"]),
          error_message: as_str(err["message"]) || "transcription_failed",
          error_code: as_str(err["code"]),
        }),
      ];
    }

    if (ev_type === "response.created") {
      const resp = as_dict(obj["response"]);
      const resp_id = as_str(resp["id"]) || as_str(obj["response_id"]) || "";
      return [new ResponseStarted({ response_id: resp_id })];
    }

    if (ev_type === "response.output_audio.delta" || ev_type === "response.audio.delta") {
      const raw_delta = as_str(obj["delta"]) ?? "";
      let audio_bytes: Uint8Array;
      try {
        audio_bytes = b64_decode(raw_delta);
      } catch (exc) {
        return [
          new RealtimeErrorEvent({
            message: `Invalid base64 audio delta: ${exc}`,
            category: "protocol_error",
            recoverable: true,
            action: "warn",
            exc,
          }),
        ];
      }
      return [
        new AssistantAudioDelta({
          audio: audio_bytes,
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
          format: this._output_audio_format,
        }),
      ];
    }

    if (ev_type === "response.output_audio.done" || ev_type === "response.audio.done") {
      return [
        new AssistantAudioDone({
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
        }),
      ];
    }

    if (
      ev_type === "response.output_audio_transcript.delta" ||
      ev_type === "response.audio_transcript.delta"
    ) {
      return [
        new AssistantTranscriptDelta({
          delta: as_str(obj["delta"]) ?? "",
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
        }),
      ];
    }

    if (
      ev_type === "response.output_audio_transcript.done" ||
      ev_type === "response.audio_transcript.done"
    ) {
      return [
        new AssistantTranscriptDone({
          transcript: as_str(obj["transcript"]) ?? "",
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
        }),
      ];
    }

    if (ev_type === "response.output_text.delta" || ev_type === "response.text.delta") {
      return [
        new AssistantTextDelta({
          delta: as_str(obj["delta"]) ?? "",
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
        }),
      ];
    }

    if (ev_type === "response.output_text.done" || ev_type === "response.text.done") {
      return [
        new AssistantTextDone({
          text: as_str(obj["text"]) ?? "",
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
          content_index: as_int(obj["content_index"]) ?? 0,
        }),
      ];
    }

    if (ev_type === "response.output_item.added") {
      const item = as_dict(obj["item"]);
      if (item["type"] === "function_call") {
        const call_id = as_str(item["call_id"]) ?? "";
        const name = as_str(item["name"]) ?? "";
        if (call_id && name) {
          this._call_names.set(call_id, name);
        }
      }
      return [new ProviderRawOutput({ event_type: ev_type, payload: raw_mapping })];
    }

    if (ev_type === "response.function_call_arguments.delta") {
      const call_id = as_str(obj["call_id"]) ?? "";
      if (seeded_call_ids.has(call_id)) {
        return [];
      }
      const delta = as_str(obj["delta"]) ?? "";
      if (call_id) {
        let buf = this._call_arg_buffers.get(call_id);
        if (!buf) {
          buf = [];
          this._call_arg_buffers.set(call_id, buf);
        }
        buf.push(delta);
      }
      return [
        new RealtimeToolCallDelta({
          call_id,
          args_delta: delta,
          name: as_str(obj["name"]) || this._call_names.get(call_id) || null,
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
        }),
      ];
    }

    if (ev_type === "response.function_call_arguments.done") {
      const call_id = as_str(obj["call_id"]) ?? "";
      if (!call_id || seeded_call_ids.has(call_id) || this._emitted_call_ids.has(call_id)) {
        return [];
      }
      const name = as_str(obj["name"]) || this._call_names.get(call_id) || "";
      const raw_args = as_str(obj["arguments"]);
      const args =
        raw_args !== null ? raw_args : (this._call_arg_buffers.get(call_id) ?? []).join("");
      if (!name) {
        this._pending_done_args.set(call_id, args);
        return [new ProviderRawOutput({ event_type: ev_type, payload: raw_mapping })];
      }
      this._emitted_call_ids.add(call_id);
      this._pending_done_args.delete(call_id);
      return [
        new RealtimeToolCallRequested({
          call_id,
          name,
          arguments: args,
          response_id: as_str(obj["response_id"]),
          item_id: as_str(obj["item_id"]),
        }),
      ];
    }

    if (ev_type === "response.output_item.done") {
      const item = as_dict(obj["item"]);
      if (item["type"] === "function_call") {
        const call_id = as_str(item["call_id"]) ?? "";
        const item_status = as_str(item["status"]);
        if (item_status !== null && item_status !== "completed") {
          this._pending_done_args.delete(call_id);
          return [new ProviderRawOutput({ event_type: ev_type, payload: raw_mapping })];
        }
        if (call_id && !seeded_call_ids.has(call_id) && !this._emitted_call_ids.has(call_id)) {
          const name = as_str(item["name"]) || this._call_names.get(call_id) || "";
          if (!name) {
            return [new ProviderRawOutput({ event_type: ev_type, payload: raw_mapping })];
          }
          const raw_args = as_str(item["arguments"]);
          let args: string;
          if (raw_args !== null) {
            args = raw_args;
            this._pending_done_args.delete(call_id);
          } else if (this._pending_done_args.has(call_id)) {
            args = this._pending_done_args.get(call_id)!;
            this._pending_done_args.delete(call_id);
          } else {
            args = (this._call_arg_buffers.get(call_id) ?? []).join("");
          }
          this._emitted_call_ids.add(call_id);
          return [
            new RealtimeToolCallRequested({
              call_id,
              name,
              arguments: args,
              response_id: as_str(obj["response_id"]),
              item_id: as_str(item["id"]),
            }),
          ];
        }
      }
      return [new ProviderRawOutput({ event_type: ev_type, payload: raw_mapping })];
    }

    if (
      ev_type === "conversation.item.created" ||
      ev_type === "conversation.item.added" ||
      ev_type === "conversation.item.done"
    ) {
      return [new ProviderRawOutput({ event_type: ev_type, payload: raw_mapping })];
    }

    if (ev_type === "conversation.item.truncated") {
      return [
        new ConversationItemTruncated({
          item_id: as_str(obj["item_id"]) ?? "",
          content_index: as_int(obj["content_index"]) ?? 0,
          audio_end_ms: as_int(obj["audio_end_ms"]) ?? 0,
        }),
      ];
    }

    if (ev_type === "response.done") {
      const resp = as_dict(obj["response"]);
      const resp_id = as_str(resp["id"]) || as_str(obj["response_id"]) || null;
      const raw_status = as_str(resp["status"]) || "completed";
      const status: "completed" | "cancelled" | "incomplete" | "failed" | "in_progress" | "unknown" =
        raw_status === "completed" ||
        raw_status === "cancelled" ||
        raw_status === "incomplete" ||
        raw_status === "failed" ||
        raw_status === "in_progress"
          ? raw_status
          : "unknown";
      const details = as_dict(resp["status_details"]);
      const usage = as_dict(resp["usage"]);
      const events: RealtimeOutputEvent[] = [];
      if (status === "failed" && Object.keys(details).length > 0) {
        const err_obj = as_dict(details["error"]);
        if (Object.keys(err_obj).length > 0) {
          const code = as_str(err_obj["code"]) || null;
          const msg = as_str(err_obj["message"]) || "response_failed";
          const err_type = as_str(err_obj["type"]);
          const cls = this._error_policy.classify_provider_error({
            code,
            message: msg,
            error_type: err_type,
          });
          events.push(
            new RealtimeErrorEvent({
              message: msg,
              category: cls.category,
              recoverable: cls.recoverable,
              action: cls.action,
              code,
              raw: err_obj as JSONMapping,
            }),
          );
        }
      }
      events.push(
        new ResponseDone({
          response_id: resp_id,
          status,
          status_details: Object.keys(details).length > 0 ? (details as JSONMapping) : null,
          usage: Object.keys(usage).length > 0 ? (usage as JSONMapping) : null,
        }),
      );
      return events;
    }

    if (ev_type === "error") {
      const err = as_dict(obj["error"]);
      const code = as_str(err["code"]) || as_str(obj["code"]) || null;
      const msg = as_str(err["message"]) || as_str(obj["message"]) || "provider_error";
      const err_type = as_str(err["type"]) || null;
      const param = as_str(err["param"]) || null;
      const cls = this._error_policy.classify_provider_error({
        code,
        message: msg,
        error_type: err_type,
      });
      return [
        new RealtimeErrorEvent({
          message: msg,
          category: cls.category,
          recoverable: cls.recoverable,
          action: cls.action,
          code,
          param,
          event_id: as_str(err["event_id"]) || as_str(obj["event_id"]) || null,
          raw: raw_mapping,
        }),
      ];
    }

    return [new ProviderRawOutput({ event_type: ev_type, payload: raw_mapping })];
  }
}

export function merge_headers(opts: {
  api_key?: string | null;
  base_headers?: Readonly<Record<string, string>> | null;
  extra_headers?: Readonly<Record<string, string>> | null;
  protocol_headers?: Readonly<Record<string, string>> | null;
}): Record<string, string> {
  const out: Record<string, string> = {};
  if (opts.protocol_headers) {
    Object.assign(out, opts.protocol_headers);
  }
  if (opts.api_key) {
    out["Authorization"] = `Bearer ${opts.api_key}`;
  }
  if (opts.base_headers) {
    Object.assign(out, opts.base_headers);
  }
  if (opts.extra_headers) {
    Object.assign(out, opts.extra_headers);
  }
  return out;
}
