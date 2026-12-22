/**
 * Configuration, capability descriptors, tool conversion, and error/interruption policies
 * for realtime model sessions.
 *
 * Mirror of Python `flops_agent/realtime/config.py`.
 */
import { normalize_tools } from "../tools/schema.js";

export type AudioEncoding = "pcm16" | "pcm24" | "g711_ulaw" | "g711_alaw";
export type OutputModality = "text" | "audio";
export type TurnDetectionMode = "server_vad" | "semantic_vad" | "none";
export type HistoryInjectionStrategy = "conversation_items" | "instructions_context";

export type RealtimeErrorCategory =
  | "auth"
  | "rate_limit"
  | "invalid_request"
  | "unsupported_operation"
  | "cancel_no_active_response"
  | "transcription_failed"
  | "transport_closed"
  | "transport_error"
  | "protocol_error"
  | "provider_internal"
  | "session_expired"
  | "unknown";

export type RealtimeErrorAction =
  | "ignore"
  | "warn"
  | "retry_or_reconnect"
  | "fallback_text_chat"
  | "terminate_call";

function _defaultParametersSchema(): Record<string, unknown> {
  return { type: "object", properties: {}, required: [] };
}

export interface AudioFormatOptions {
  encoding?: AudioEncoding;
  sample_rate?: number;
  channels?: number;
}

export class AudioFormat {
  readonly encoding: AudioEncoding;
  readonly sample_rate: number;
  readonly channels: number;

  constructor(
    encodingOrOptions: AudioEncoding | AudioFormatOptions = "pcm16",
    sample_rate: number = 24000,
    channels: number = 1,
  ) {
    if (typeof encodingOrOptions === "object" && encodingOrOptions !== null) {
      this.encoding = encodingOrOptions.encoding ?? "pcm16";
      this.sample_rate = encodingOrOptions.sample_rate ?? 24000;
      this.channels = encodingOrOptions.channels ?? 1;
    } else {
      this.encoding = encodingOrOptions;
      this.sample_rate = sample_rate;
      this.channels = channels;
    }
    Object.freeze(this);
  }

  openai_ga_format(): Record<string, unknown> {
    if (this.encoding === "g711_ulaw") {
      return { type: "audio/pcmu" };
    }
    if (this.encoding === "g711_alaw") {
      return { type: "audio/pcma" };
    }
    return { type: "audio/pcm", rate: this.sample_rate };
  }

  openai_beta_format(): string {
    if (
      this.encoding === "pcm16" ||
      this.encoding === "pcm24" ||
      this.encoding === "g711_ulaw" ||
      this.encoding === "g711_alaw"
    ) {
      return this.encoding;
    }
    return "pcm16";
  }
}

export interface TranscriptionConfigOptions {
  enabled?: boolean;
  model?: string | null;
  language?: string | null;
  prompt?: string | null;
}

export class TranscriptionConfig {
  readonly enabled: boolean;
  readonly model: string | null;
  readonly language: string | null;
  readonly prompt: string | null;

  constructor(options: TranscriptionConfigOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.model = options.model ?? null;
    this.language = options.language ?? null;
    this.prompt = options.prompt ?? null;
    Object.freeze(this);
  }
}

export interface TurnDetectionConfigOptions {
  mode?: TurnDetectionMode;
  threshold?: number | null;
  prefix_padding_ms?: number | null;
  silence_duration_ms?: number | null;
  create_response?: boolean;
  interrupt_response?: boolean;
  eagerness?: "low" | "medium" | "high" | "auto" | null;
}

export class TurnDetectionConfig {
  readonly mode: TurnDetectionMode;
  readonly threshold: number | null;
  readonly prefix_padding_ms: number | null;
  readonly silence_duration_ms: number | null;
  readonly create_response: boolean;
  readonly interrupt_response: boolean;
  readonly eagerness: "low" | "medium" | "high" | "auto" | null;

  constructor(options: TurnDetectionConfigOptions = {}) {
    this.mode = options.mode ?? "server_vad";
    this.threshold = options.threshold ?? null;
    this.prefix_padding_ms = options.prefix_padding_ms ?? null;
    this.silence_duration_ms = options.silence_duration_ms ?? null;
    this.create_response = options.create_response ?? true;
    this.interrupt_response = options.interrupt_response ?? true;
    this.eagerness = options.eagerness ?? null;
    Object.freeze(this);
  }
}

export interface RealtimeToolDefinitionOptions {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export class RealtimeToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;

  constructor(options: RealtimeToolDefinitionOptions) {
    this.name = options.name;
    this.description = options.description ?? "";
    this.parameters = options.parameters ? { ...options.parameters } : _defaultParametersSchema();
    Object.freeze(this);
  }

  to_realtime_schema(): Record<string, unknown> {
    return {
      type: "function",
      name: this.name,
      description: this.description,
      parameters: { ...this.parameters },
    };
  }

  to_nested_schema(): Record<string, unknown> {
    return {
      type: "function",
      function: {
        name: this.name,
        description: this.description,
        parameters: { ...this.parameters },
      },
    };
  }
}

export function tool_definitions_from_schemas(
  tools: ReadonlyArray<unknown>,
): readonly RealtimeToolDefinition[] {
  const out: RealtimeToolDefinition[] = [];
  const chatLike: unknown[] = [];
  for (const item of tools) {
    if (item instanceof RealtimeToolDefinition) {
      out.push(item);
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const m = item as Record<string, unknown>;
      if (m["type"] === "function" && typeof m["name"] === "string" && !("function" in m)) {
        const params =
          m["parameters"] && typeof m["parameters"] === "object" && !Array.isArray(m["parameters"])
            ? { ...(m["parameters"] as Record<string, unknown>) }
            : _defaultParametersSchema();
        out.push(
          new RealtimeToolDefinition({
            name: String(m["name"]),
            description: String(m["description"] ?? ""),
            parameters: params,
          }),
        );
        continue;
      }
    }
    chatLike.push(item);
  }

  if (chatLike.length > 0) {
    const [schemas] = normalize_tools(chatLike);
    for (const schema of schemas) {
      const fnRaw = schema["function"];
      const fn =
        fnRaw && typeof fnRaw === "object" && !Array.isArray(fnRaw)
          ? (fnRaw as Record<string, unknown>)
          : (schema as Record<string, unknown>);
      const name = fn["name"];
      if (typeof name !== "string" || !name) {
        continue;
      }
      const params =
        fn["parameters"] && typeof fn["parameters"] === "object" && !Array.isArray(fn["parameters"])
          ? { ...(fn["parameters"] as Record<string, unknown>) }
          : _defaultParametersSchema();
      out.push(
        new RealtimeToolDefinition({
          name,
          description: String(fn["description"] ?? ""),
          parameters: params,
        }),
      );
    }
  }
  return Object.freeze(out);
}

export interface RealtimeSessionConfigOptions {
  instructions?: string;
  voice?: string | null;
  output_modalities?: ReadonlyArray<OutputModality>;
  input_audio_format?: AudioFormat;
  output_audio_format?: AudioFormat;
  transcription?: TranscriptionConfig;
  turn_detection?: TurnDetectionConfig | null;
  tools?: ReadonlyArray<RealtimeToolDefinition> | null;
  tool_choice?: unknown;
  max_output_tokens?: number | "inf" | null;
  temperature?: number | null;
  extra_session_fields?: Record<string, unknown>;
}

export class RealtimeSessionConfig {
  readonly instructions: string;
  readonly voice: string | null;
  readonly output_modalities: readonly OutputModality[];
  readonly input_audio_format: AudioFormat;
  readonly output_audio_format: AudioFormat;
  readonly transcription: TranscriptionConfig;
  readonly turn_detection: TurnDetectionConfig | null;
  readonly tools: readonly RealtimeToolDefinition[] | null;
  readonly tool_choice: unknown;
  readonly max_output_tokens: number | "inf" | null;
  readonly temperature: number | null;
  readonly extra_session_fields: Record<string, unknown>;

  constructor(options: RealtimeSessionConfigOptions = {}) {
    this.instructions = options.instructions ?? "";
    this.voice = options.voice ?? null;
    this.output_modalities = Object.freeze([...(options.output_modalities ?? ["audio"])]);
    this.input_audio_format = options.input_audio_format ?? new AudioFormat();
    this.output_audio_format = options.output_audio_format ?? new AudioFormat();
    this.transcription = options.transcription ?? new TranscriptionConfig();
    this.turn_detection =
      options.turn_detection === undefined ? new TurnDetectionConfig() : options.turn_detection;
    this.tools = options.tools === undefined || options.tools === null ? null : Object.freeze([...options.tools]);
    this.tool_choice = options.tool_choice ?? "auto";
    this.max_output_tokens = options.max_output_tokens ?? null;
    this.temperature = options.temperature ?? null;
    this.extra_session_fields = options.extra_session_fields ? { ...options.extra_session_fields } : {};
    Object.freeze(this);
  }

  with(patch: RealtimeSessionConfigOptions): RealtimeSessionConfig {
    return new RealtimeSessionConfig({
      instructions: patch.instructions ?? this.instructions,
      voice: patch.voice !== undefined ? patch.voice : this.voice,
      output_modalities: patch.output_modalities ?? this.output_modalities,
      input_audio_format: patch.input_audio_format ?? this.input_audio_format,
      output_audio_format: patch.output_audio_format ?? this.output_audio_format,
      transcription: patch.transcription ?? this.transcription,
      turn_detection: patch.turn_detection !== undefined ? patch.turn_detection : this.turn_detection,
      tools: patch.tools !== undefined ? patch.tools : this.tools,
      tool_choice: patch.tool_choice !== undefined ? patch.tool_choice : this.tool_choice,
      max_output_tokens:
        patch.max_output_tokens !== undefined ? patch.max_output_tokens : this.max_output_tokens,
      temperature: patch.temperature !== undefined ? patch.temperature : this.temperature,
      extra_session_fields: patch.extra_session_fields ?? this.extra_session_fields,
    });
  }
}

export interface RealtimeCapabilitiesOptions {
  provider: string;
  protocol_mode: string;
  supports_audio_input?: boolean;
  supports_audio_output?: boolean;
  supports_image_input?: boolean;
  supports_history_image_item_create?: boolean;
  supports_text_input?: boolean;
  supports_tool_calling?: boolean;
  supports_conversation_item_create?: boolean;
  supports_assistant_text_item_create?: boolean;
  supports_function_call_item_create?: boolean;
  supports_function_call_output_item_create?: boolean;
  supports_assistant_audio_replay?: boolean;
  supports_user_audio_replay_from_text_history?: boolean;
  supports_response_cancel?: boolean;
  supports_item_truncate?: boolean;
  supports_output_audio_clear?: boolean;
  supports_simultaneous_text_and_audio_modality?: boolean;
  preferred_history_injection?: HistoryInjectionStrategy;
  notes?: ReadonlyArray<string>;
}

export class RealtimeCapabilities {
  readonly provider: string;
  readonly protocol_mode: string;
  readonly supports_audio_input: boolean;
  readonly supports_audio_output: boolean;
  readonly supports_image_input: boolean;
  readonly supports_history_image_item_create: boolean;
  readonly supports_text_input: boolean;
  readonly supports_tool_calling: boolean;
  readonly supports_conversation_item_create: boolean;
  readonly supports_assistant_text_item_create: boolean;
  readonly supports_function_call_item_create: boolean;
  readonly supports_function_call_output_item_create: boolean;
  readonly supports_assistant_audio_replay: boolean;
  readonly supports_user_audio_replay_from_text_history: boolean;
  readonly supports_response_cancel: boolean;
  readonly supports_item_truncate: boolean;
  readonly supports_output_audio_clear: boolean;
  readonly supports_simultaneous_text_and_audio_modality: boolean;
  readonly preferred_history_injection: HistoryInjectionStrategy;
  readonly notes: readonly string[];

  constructor(options: RealtimeCapabilitiesOptions) {
    this.provider = options.provider;
    this.protocol_mode = options.protocol_mode;
    this.supports_audio_input = options.supports_audio_input ?? true;
    this.supports_audio_output = options.supports_audio_output ?? true;
    this.supports_image_input = options.supports_image_input ?? false;
    this.supports_history_image_item_create = options.supports_history_image_item_create ?? false;
    this.supports_text_input = options.supports_text_input ?? true;
    this.supports_tool_calling = options.supports_tool_calling ?? true;
    this.supports_conversation_item_create = options.supports_conversation_item_create ?? true;
    this.supports_assistant_text_item_create = options.supports_assistant_text_item_create ?? true;
    this.supports_function_call_item_create = options.supports_function_call_item_create ?? true;
    this.supports_function_call_output_item_create =
      options.supports_function_call_output_item_create ?? true;
    this.supports_assistant_audio_replay = options.supports_assistant_audio_replay ?? false;
    this.supports_user_audio_replay_from_text_history =
      options.supports_user_audio_replay_from_text_history ?? false;
    this.supports_response_cancel = options.supports_response_cancel ?? true;
    this.supports_item_truncate = options.supports_item_truncate ?? true;
    this.supports_output_audio_clear = options.supports_output_audio_clear ?? false;
    this.supports_simultaneous_text_and_audio_modality =
      options.supports_simultaneous_text_and_audio_modality ?? false;
    this.preferred_history_injection = options.preferred_history_injection ?? "conversation_items";
    this.notes = Object.freeze([...(options.notes ?? [])]);
    Object.freeze(this);
  }
}

export class ErrorClassification {
  readonly category: RealtimeErrorCategory;
  readonly recoverable: boolean;
  readonly action: RealtimeErrorAction;

  constructor(category: RealtimeErrorCategory, recoverable: boolean, action: RealtimeErrorAction) {
    this.category = category;
    this.recoverable = recoverable;
    this.action = action;
    Object.freeze(this);
  }
}

export interface RealtimeErrorPolicyOptions {
  benign_cancel_codes?: ReadonlyArray<string>;
  auth_codes?: ReadonlyArray<string>;
  rate_limit_codes?: ReadonlyArray<string>;
  session_expired_codes?: ReadonlyArray<string>;
  unsupported_codes?: ReadonlyArray<string>;
}

export class RealtimeErrorPolicy {
  readonly benign_cancel_codes: readonly string[];
  readonly auth_codes: readonly string[];
  readonly rate_limit_codes: readonly string[];
  readonly session_expired_codes: readonly string[];
  readonly unsupported_codes: readonly string[];

  constructor(options: RealtimeErrorPolicyOptions = {}) {
    this.benign_cancel_codes = Object.freeze([
      ...(options.benign_cancel_codes ?? [
        "response_cancel_not_active",
        "invalid_request_error.no_active_response",
      ]),
    ]);
    this.auth_codes = Object.freeze([
      ...(options.auth_codes ?? [
        "invalid_api_key",
        "authentication_error",
        "unauthorized",
        "invalid_auth",
        "InvalidApiKey",
      ]),
    ]);
    this.rate_limit_codes = Object.freeze([
      ...(options.rate_limit_codes ?? [
        "rate_limit_exceeded",
        "Throttling",
        "Throttling.RateQuota",
      ]),
    ]);
    this.session_expired_codes = Object.freeze([
      ...(options.session_expired_codes ?? [
        "session_expired",
        "session_timeout",
        "max_session_duration_exceeded",
      ]),
    ]);
    this.unsupported_codes = Object.freeze([
      ...(options.unsupported_codes ?? [
        "unsupported_operation",
        "unsupported_event",
        "invalid_event_type",
        "unknown_event",
      ]),
    ]);
    Object.freeze(this);
  }

  classify_provider_error(options: {
    code?: string | null;
    message?: string;
    error_type?: string | null;
  } = {}): ErrorClassification {
    const codeNorm = (options.code ?? "").trim();
    const msgLower = (options.message ?? "").toLowerCase();
    const typeLower = (options.error_type ?? "").toLowerCase();

    if (
      this.benign_cancel_codes.includes(codeNorm) ||
      (msgLower.includes("no active response") && msgLower.includes("cancel"))
    ) {
      return new ErrorClassification("cancel_no_active_response", true, "ignore");
    }
    if (
      this.auth_codes.includes(codeNorm) ||
      typeLower.includes("authentication") ||
      msgLower.includes("unauthorized") ||
      msgLower.includes("invalid api key")
    ) {
      return new ErrorClassification("auth", false, "terminate_call");
    }
    if (
      this.session_expired_codes.includes(codeNorm) ||
      msgLower.includes("session expired") ||
      msgLower.includes("maximum duration")
    ) {
      return new ErrorClassification("session_expired", false, "retry_or_reconnect");
    }
    if (
      this.rate_limit_codes.includes(codeNorm) ||
      msgLower.includes("rate limit") ||
      msgLower.includes("throttl")
    ) {
      return new ErrorClassification("rate_limit", true, "warn");
    }
    if (
      this.unsupported_codes.includes(codeNorm) ||
      msgLower.includes("not supported") ||
      msgLower.includes("unsupported")
    ) {
      return new ErrorClassification("unsupported_operation", true, "warn");
    }
    if (msgLower.includes("audio_end_ms") || msgLower.includes("truncate")) {
      return new ErrorClassification("invalid_request", true, "warn");
    }
    if (typeLower.includes("server_error") || msgLower.includes("internal")) {
      return new ErrorClassification("provider_internal", true, "retry_or_reconnect");
    }
    if (typeLower.includes("invalid_request") || codeNorm.toLowerCase().includes("invalid")) {
      return new ErrorClassification("invalid_request", true, "warn");
    }
    return new ErrorClassification("unknown", true, "warn");
  }

  classify_transport_error(
    exc: unknown,
    options: { close_code?: number | null } = {},
  ): ErrorClassification {
    const closeCode = options.close_code ?? null;
    if (closeCode === 1008 || closeCode === 4001 || closeCode === 4003) {
      return new ErrorClassification("auth", false, "terminate_call");
    }
    if (closeCode === 1000 || closeCode === 1001) {
      return new ErrorClassification("transport_closed", false, "terminate_call");
    }
    if (closeCode !== null && closeCode >= 1002) {
      return new ErrorClassification("transport_closed", false, "retry_or_reconnect");
    }
    const msg = (exc instanceof Error ? exc.message : String(exc)).toLowerCase();
    if (msg.includes("401") || msg.includes("403") || msg.includes("unauthorized")) {
      return new ErrorClassification("auth", false, "terminate_call");
    }
    return new ErrorClassification("transport_error", false, "retry_or_reconnect");
  }
}

export interface InterruptionPolicyOptions {
  cancel_active_response_on_user_speech?: boolean;
  truncate_assistant_audio_on_interrupt?: boolean;
  clear_output_audio_buffer_on_interrupt?: boolean;
  mark_interrupted_transcript_fidelity?: boolean;
  synthesize_aborted_tool_results_on_call_end?: boolean;
  auto_respond_when_all_tools_done?: boolean;
  write_back_mode?: "anchor_and_replace" | "arrival_order";
}

export class InterruptionPolicy {
  readonly cancel_active_response_on_user_speech: boolean;
  readonly truncate_assistant_audio_on_interrupt: boolean;
  readonly clear_output_audio_buffer_on_interrupt: boolean;
  readonly mark_interrupted_transcript_fidelity: boolean;
  readonly synthesize_aborted_tool_results_on_call_end: boolean;
  readonly auto_respond_when_all_tools_done: boolean;
  readonly write_back_mode: "anchor_and_replace" | "arrival_order";

  constructor(options: InterruptionPolicyOptions = {}) {
    this.cancel_active_response_on_user_speech = options.cancel_active_response_on_user_speech ?? true;
    this.truncate_assistant_audio_on_interrupt = options.truncate_assistant_audio_on_interrupt ?? true;
    this.clear_output_audio_buffer_on_interrupt = options.clear_output_audio_buffer_on_interrupt ?? false;
    this.mark_interrupted_transcript_fidelity = options.mark_interrupted_transcript_fidelity ?? true;
    this.synthesize_aborted_tool_results_on_call_end =
      options.synthesize_aborted_tool_results_on_call_end ?? true;
    this.auto_respond_when_all_tools_done = options.auto_respond_when_all_tools_done ?? true;
    this.write_back_mode = options.write_back_mode ?? "anchor_and_replace";
    Object.freeze(this);
  }
}
