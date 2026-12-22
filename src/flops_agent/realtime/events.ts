/**
 * Strongly-typed bidirectional input and output event vocabulary for realtime models.
 *
 * Mirror of Python `flops_agent/realtime/events.py`.
 */
import type { JSONMapping, ToolCall } from "../entities/contracts.js";
import type { MessageDict } from "../entities/session.js";
import type {
  AudioFormat,
  OutputModality,
  RealtimeCapabilities,
  RealtimeErrorAction,
  RealtimeErrorCategory,
  RealtimeSessionConfig,
} from "./config.js";
import {
  type HistoryReplayReport,
  type RealtimeHistoryItem,
  type WriteBackFidelity,
  tool_call_from_realtime,
} from "./history.js";

export type RealtimeCloseReason =
  | "client_close"
  | "call_ended"
  | "server_close"
  | "session_expired"
  | "error"
  | "cancelled";

export type TranscriptFidelity = "provider_asr" | "client_text";

export type SessionWriteBackRecordKind =
  | "user_audio_placeholder"
  | "user_transcript"
  | "user_transcript_failed"
  | "user_image_placeholder"
  | "assistant_transcript"
  | "assistant_text"
  | "interrupted_assistant_transcript"
  | "tool_exchange"
  | "assistant_tool_calls"
  | "tool_result"
  | "aborted_tool_result";

export type SessionWriteBackOperation = "append" | "replace";

// ──────────────────────────────────────────────────────────────────────────────
//  Client -> Realtime Session (Input Events)
// ──────────────────────────────────────────────────────────────────────────────

export class SessionUpdateInput {
  readonly kind = "session.update" as const;
  readonly config: RealtimeSessionConfig;
  readonly event_id: string | null;

  constructor(options: { config: RealtimeSessionConfig; event_id?: string | null }) {
    this.config = options.config;
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class InputAudioAppend {
  readonly kind = "input_audio.append" as const;
  readonly audio: Uint8Array;
  readonly format: AudioFormat | null;
  readonly event_id: string | null;

  constructor(options: { audio: Uint8Array; format?: AudioFormat | null; event_id?: string | null }) {
    this.audio = options.audio;
    this.format = options.format ?? null;
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class InputAudioCommit {
  readonly kind = "input_audio.commit" as const;
  readonly event_id: string | null;

  constructor(options: { event_id?: string | null } = {}) {
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class InputAudioClear {
  readonly kind = "input_audio.clear" as const;
  readonly event_id: string | null;

  constructor(options: { event_id?: string | null } = {}) {
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class InputImageAppend {
  readonly kind = "input_image.append" as const;
  readonly image: Uint8Array;
  readonly mime_type: string;
  readonly detail: "auto" | "low" | "high";
  readonly event_id: string | null;

  constructor(options: {
    image: Uint8Array;
    mime_type?: string;
    detail?: "auto" | "low" | "high";
    event_id?: string | null;
  }) {
    this.image = options.image;
    this.mime_type = options.mime_type ?? "image/jpeg";
    this.detail = options.detail ?? "auto";
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class InputTextMessage {
  readonly kind = "input_text.message" as const;
  readonly text: string;
  readonly role: "user" | "system";
  readonly item_id: string | null;
  readonly trigger_response: boolean;
  readonly event_id: string | null;

  constructor(options: {
    text: string;
    role?: "user" | "system";
    item_id?: string | null;
    trigger_response?: boolean;
    event_id?: string | null;
  }) {
    this.text = options.text;
    this.role = options.role ?? "user";
    this.item_id = options.item_id ?? null;
    this.trigger_response = options.trigger_response ?? false;
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class HistoryItemInject {
  readonly kind = "history.item_inject" as const;
  readonly item: RealtimeHistoryItem;
  readonly previous_item_id: string | null;
  readonly event_id: string | null;

  constructor(options: {
    item: RealtimeHistoryItem;
    previous_item_id?: string | null;
    event_id?: string | null;
  }) {
    this.item = options.item;
    this.previous_item_id = options.previous_item_id ?? null;
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class ToolResultInput {
  readonly kind = "tool.result" as const;
  readonly call_id: string;
  readonly output: string;
  readonly ok: boolean;
  readonly tool_name: string | null;
  readonly item_id: string | null;
  readonly trigger_response: boolean;
  readonly event_id: string | null;

  constructor(options: {
    call_id: string;
    output: string;
    ok?: boolean;
    tool_name?: string | null;
    item_id?: string | null;
    trigger_response?: boolean;
    event_id?: string | null;
  }) {
    this.call_id = options.call_id;
    this.output = options.output;
    this.ok = options.ok ?? true;
    this.tool_name = options.tool_name ?? null;
    this.item_id = options.item_id ?? null;
    this.trigger_response = options.trigger_response ?? false;
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class ResponseCreateInput {
  readonly kind = "response.create" as const;
  readonly instructions: string | null;
  readonly modalities: readonly OutputModality[] | null;
  readonly metadata: JSONMapping | null;
  readonly event_id: string | null;

  constructor(options: {
    instructions?: string | null;
    modalities?: ReadonlyArray<OutputModality> | null;
    metadata?: JSONMapping | null;
    event_id?: string | null;
  } = {}) {
    this.instructions = options.instructions ?? null;
    this.modalities = options.modalities ? Object.freeze([...options.modalities]) : null;
    this.metadata = options.metadata ?? null;
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class ResponseCancelInput {
  readonly kind = "response.cancel" as const;
  readonly response_id: string | null;
  readonly reason: string;
  readonly event_id: string | null;

  constructor(options: {
    response_id?: string | null;
    reason?: string;
    event_id?: string | null;
  } = {}) {
    this.response_id = options.response_id ?? null;
    this.reason = options.reason ?? "user_interrupt";
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class AssistantAudioTruncateInput {
  readonly kind = "assistant_audio.truncate" as const;
  readonly item_id: string;
  readonly audio_end_ms: number;
  readonly content_index: number;
  readonly event_id: string | null;

  constructor(options: {
    item_id: string;
    audio_end_ms: number;
    content_index?: number;
    event_id?: string | null;
  }) {
    this.item_id = options.item_id;
    this.audio_end_ms = options.audio_end_ms;
    this.content_index = options.content_index ?? 0;
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class OutputAudioClearInput {
  readonly kind = "output_audio.clear" as const;
  readonly event_id: string | null;

  constructor(options: { event_id?: string | null } = {}) {
    this.event_id = options.event_id ?? null;
    Object.freeze(this);
  }
}

export class ProviderRawInput {
  readonly kind = "provider.raw_input" as const;
  readonly event_type: string;
  readonly payload: JSONMapping;

  constructor(options: { event_type: string; payload: JSONMapping }) {
    this.event_type = options.event_type;
    this.payload = options.payload;
    Object.freeze(this);
  }
}

export type RealtimeInputEvent =
  | SessionUpdateInput
  | InputAudioAppend
  | InputAudioCommit
  | InputAudioClear
  | InputImageAppend
  | InputTextMessage
  | HistoryItemInject
  | ToolResultInput
  | ResponseCreateInput
  | ResponseCancelInput
  | AssistantAudioTruncateInput
  | OutputAudioClearInput
  | ProviderRawInput;

// ──────────────────────────────────────────────────────────────────────────────
//  Realtime Session -> Product / Bridge (Output Events)
// ──────────────────────────────────────────────────────────────────────────────

export class RealtimeSessionStarted {
  readonly kind = "session.started" as const;
  readonly provider: string;
  readonly model: string;
  readonly session_id: string | null;
  readonly capabilities: RealtimeCapabilities | null;
  readonly raw_session: JSONMapping | null;

  constructor(options: {
    provider: string;
    model: string;
    session_id?: string | null;
    capabilities?: RealtimeCapabilities | null;
    raw_session?: JSONMapping | null;
  }) {
    this.provider = options.provider;
    this.model = options.model;
    this.session_id = options.session_id ?? null;
    this.capabilities = options.capabilities ?? null;
    this.raw_session = options.raw_session ?? null;
    Object.freeze(this);
  }
}

export class RealtimeSessionUpdated {
  readonly kind = "session.updated" as const;
  readonly session_id: string | null;
  readonly raw_session: JSONMapping | null;

  constructor(options: { session_id?: string | null; raw_session?: JSONMapping | null } = {}) {
    this.session_id = options.session_id ?? null;
    this.raw_session = options.raw_session ?? null;
    Object.freeze(this);
  }
}

export class RealtimeSessionEnded {
  readonly kind = "session.ended" as const;
  readonly reason: RealtimeCloseReason;
  readonly code: number | null;
  readonly detail: string;
  readonly clean: boolean;

  constructor(options: {
    reason: RealtimeCloseReason;
    code?: number | null;
    detail?: string;
    clean?: boolean;
  }) {
    this.reason = options.reason;
    this.code = options.code ?? null;
    this.detail = options.detail ?? "";
    this.clean = options.clean ?? true;
    Object.freeze(this);
  }
}

export class UserSpeechStarted {
  readonly kind = "user_speech.started" as const;
  readonly item_id: string | null;
  readonly audio_start_ms: number | null;

  constructor(options: { item_id?: string | null; audio_start_ms?: number | null } = {}) {
    this.item_id = options.item_id ?? null;
    this.audio_start_ms = options.audio_start_ms ?? null;
    Object.freeze(this);
  }
}

export class UserSpeechStopped {
  readonly kind = "user_speech.stopped" as const;
  readonly item_id: string | null;
  readonly audio_end_ms: number | null;

  constructor(options: { item_id?: string | null; audio_end_ms?: number | null } = {}) {
    this.item_id = options.item_id ?? null;
    this.audio_end_ms = options.audio_end_ms ?? null;
    Object.freeze(this);
  }
}

export class InputAudioCommitted {
  readonly kind = "input_audio.committed" as const;
  readonly item_id: string | null;
  readonly previous_item_id: string | null;

  constructor(options: { item_id?: string | null; previous_item_id?: string | null } = {}) {
    this.item_id = options.item_id ?? null;
    this.previous_item_id = options.previous_item_id ?? null;
    Object.freeze(this);
  }
}

export class UserTranscriptDelta {
  readonly kind = "user_transcript.delta" as const;
  readonly delta: string;
  readonly item_id: string | null;
  readonly content_index: number;

  constructor(options: { delta: string; item_id?: string | null; content_index?: number }) {
    this.delta = options.delta;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    Object.freeze(this);
  }
}

export class UserTranscriptDone {
  readonly kind = "user_transcript.done" as const;
  readonly transcript: string;
  readonly item_id: string | null;
  readonly content_index: number;
  readonly fidelity: TranscriptFidelity;

  constructor(options: {
    transcript: string;
    item_id?: string | null;
    content_index?: number;
    fidelity?: TranscriptFidelity;
  }) {
    this.transcript = options.transcript;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    this.fidelity = options.fidelity ?? "provider_asr";
    Object.freeze(this);
  }
}

export class UserTranscriptFailed {
  readonly kind = "user_transcript.failed" as const;
  readonly item_id: string | null;
  readonly error_message: string;
  readonly error_code: string | null;

  constructor(options: {
    item_id?: string | null;
    error_message?: string;
    error_code?: string | null;
  } = {}) {
    this.item_id = options.item_id ?? null;
    this.error_message = options.error_message ?? "";
    this.error_code = options.error_code ?? null;
    Object.freeze(this);
  }
}

export class ResponseStarted {
  readonly kind = "response.started" as const;
  readonly response_id: string;

  constructor(options: { response_id: string }) {
    this.response_id = options.response_id;
    Object.freeze(this);
  }
}

export class AssistantAudioDelta {
  readonly kind = "assistant_audio.delta" as const;
  readonly audio: Uint8Array;
  readonly response_id: string | null;
  readonly item_id: string | null;
  readonly content_index: number;
  readonly format: AudioFormat | null;

  constructor(options: {
    audio: Uint8Array;
    response_id?: string | null;
    item_id?: string | null;
    content_index?: number;
    format?: AudioFormat | null;
  }) {
    this.audio = options.audio;
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    this.format = options.format ?? null;
    Object.freeze(this);
  }
}

export class AssistantAudioDone {
  readonly kind = "assistant_audio.done" as const;
  readonly response_id: string | null;
  readonly item_id: string | null;
  readonly content_index: number;

  constructor(options: {
    response_id?: string | null;
    item_id?: string | null;
    content_index?: number;
  } = {}) {
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    Object.freeze(this);
  }
}

export class AssistantTranscriptDelta {
  readonly kind = "assistant_transcript.delta" as const;
  readonly delta: string;
  readonly response_id: string | null;
  readonly item_id: string | null;
  readonly content_index: number;

  constructor(options: {
    delta: string;
    response_id?: string | null;
    item_id?: string | null;
    content_index?: number;
  }) {
    this.delta = options.delta;
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    Object.freeze(this);
  }
}

export class AssistantTranscriptDone {
  readonly kind = "assistant_transcript.done" as const;
  readonly transcript: string;
  readonly response_id: string | null;
  readonly item_id: string | null;
  readonly content_index: number;

  constructor(options: {
    transcript: string;
    response_id?: string | null;
    item_id?: string | null;
    content_index?: number;
  }) {
    this.transcript = options.transcript;
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    Object.freeze(this);
  }
}

export class AssistantTextDelta {
  readonly kind = "assistant_text.delta" as const;
  readonly delta: string;
  readonly response_id: string | null;
  readonly item_id: string | null;
  readonly content_index: number;

  constructor(options: {
    delta: string;
    response_id?: string | null;
    item_id?: string | null;
    content_index?: number;
  }) {
    this.delta = options.delta;
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    Object.freeze(this);
  }
}

export class AssistantTextDone {
  readonly kind = "assistant_text.done" as const;
  readonly text: string;
  readonly response_id: string | null;
  readonly item_id: string | null;
  readonly content_index: number;

  constructor(options: {
    text: string;
    response_id?: string | null;
    item_id?: string | null;
    content_index?: number;
  }) {
    this.text = options.text;
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    this.content_index = options.content_index ?? 0;
    Object.freeze(this);
  }
}

export type ResponseDoneStatus =
  | "completed"
  | "cancelled"
  | "incomplete"
  | "failed"
  | "in_progress"
  | "unknown";

export class ResponseDone {
  readonly kind = "response.done" as const;
  readonly response_id: string | null;
  readonly status: ResponseDoneStatus;
  readonly status_details: JSONMapping | null;
  readonly usage: JSONMapping | null;

  constructor(options: {
    response_id?: string | null;
    status?: ResponseDoneStatus;
    status_details?: JSONMapping | null;
    usage?: JSONMapping | null;
  } = {}) {
    this.response_id = options.response_id ?? null;
    this.status = options.status ?? "completed";
    this.status_details = options.status_details ?? null;
    this.usage = options.usage ?? null;
    Object.freeze(this);
  }
}

export class ResponseInterrupted {
  readonly kind = "response.interrupted" as const;
  readonly response_id: string | null;
  readonly item_id: string | null;
  readonly reason: string;
  readonly truncated_at_ms: number | null;
  readonly truncation_supported: boolean;

  constructor(options: {
    response_id?: string | null;
    item_id?: string | null;
    reason?: string;
    truncated_at_ms?: number | null;
    truncation_supported?: boolean;
  } = {}) {
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    this.reason = options.reason ?? "user_interrupt";
    this.truncated_at_ms = options.truncated_at_ms ?? null;
    this.truncation_supported = options.truncation_supported ?? true;
    Object.freeze(this);
  }
}

export class ConversationItemTruncated {
  readonly kind = "conversation_item.truncated" as const;
  readonly item_id: string;
  readonly content_index: number;
  readonly audio_end_ms: number;

  constructor(options: { item_id: string; content_index?: number; audio_end_ms?: number }) {
    this.item_id = options.item_id;
    this.content_index = options.content_index ?? 0;
    this.audio_end_ms = options.audio_end_ms ?? 0;
    Object.freeze(this);
  }
}

export class RealtimeToolCallDelta {
  readonly kind = "tool_call.delta" as const;
  readonly call_id: string;
  readonly args_delta: string;
  readonly name: string | null;
  readonly response_id: string | null;
  readonly item_id: string | null;

  constructor(options: {
    call_id: string;
    args_delta: string;
    name?: string | null;
    response_id?: string | null;
    item_id?: string | null;
  }) {
    this.call_id = options.call_id;
    this.args_delta = options.args_delta;
    this.name = options.name ?? null;
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    Object.freeze(this);
  }
}

export class RealtimeToolCallRequested {
  readonly kind = "tool_call.requested" as const;
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
  readonly response_id: string | null;
  readonly item_id: string | null;

  constructor(options: {
    call_id: string;
    name: string;
    arguments: string;
    response_id?: string | null;
    item_id?: string | null;
  }) {
    this.call_id = options.call_id;
    this.name = options.name;
    this.arguments = options.arguments;
    this.response_id = options.response_id ?? null;
    this.item_id = options.item_id ?? null;
    Object.freeze(this);
  }

  to_tool_call(): ToolCall {
    return tool_call_from_realtime(this.call_id, this.name, this.arguments);
  }
}

export class RealtimeToolResultRecorded {
  readonly kind = "tool_result.recorded" as const;
  readonly call_id: string;
  readonly tool_name: string;
  readonly output: string;
  readonly ok: boolean;

  constructor(options: { call_id: string; tool_name: string; output: string; ok?: boolean }) {
    this.call_id = options.call_id;
    this.tool_name = options.tool_name;
    this.output = options.output;
    this.ok = options.ok ?? true;
    Object.freeze(this);
  }
}

export class HistorySeedApplied {
  readonly kind = "history.seed_applied" as const;
  readonly report: HistoryReplayReport;

  constructor(options: { report: HistoryReplayReport }) {
    this.report = options.report;
    Object.freeze(this);
  }
}

export class SessionWriteBackEvent {
  readonly kind = "session.write_back" as const;
  readonly session_id: string;
  readonly call_id: string;
  readonly record_kind: SessionWriteBackRecordKind;
  readonly messages: readonly MessageDict[];
  readonly fidelity: WriteBackFidelity;
  readonly operation: SessionWriteBackOperation;
  readonly idempotency_key: string;
  readonly causal_index: number;
  readonly item_id: string | null;
  readonly previous_item_id: string | null;
  readonly replaces_item_id: string | null;
  readonly replaces_external_id: string | null;
  readonly tool_call_id: string | null;
  readonly interrupted: boolean;
  readonly heard_audio_end_ms: number | null;
  readonly transcript_may_exceed_heard_audio: boolean;

  constructor(options: {
    session_id: string;
    call_id: string;
    record_kind: SessionWriteBackRecordKind;
    messages: ReadonlyArray<MessageDict>;
    fidelity: WriteBackFidelity;
    operation?: SessionWriteBackOperation;
    idempotency_key?: string;
    causal_index?: number;
    item_id?: string | null;
    previous_item_id?: string | null;
    replaces_item_id?: string | null;
    replaces_external_id?: string | null;
    tool_call_id?: string | null;
    interrupted?: boolean;
    heard_audio_end_ms?: number | null;
    transcript_may_exceed_heard_audio?: boolean;
  }) {
    this.session_id = options.session_id;
    this.call_id = options.call_id;
    this.record_kind = options.record_kind;
    this.messages = Object.freeze([...options.messages]);
    this.fidelity = options.fidelity;
    this.operation = options.operation ?? "append";
    this.idempotency_key = options.idempotency_key ?? "";
    this.causal_index = options.causal_index ?? 0;
    this.item_id = options.item_id ?? null;
    this.previous_item_id = options.previous_item_id ?? null;
    this.replaces_item_id = options.replaces_item_id ?? null;
    this.replaces_external_id = options.replaces_external_id ?? null;
    this.tool_call_id = options.tool_call_id ?? null;
    this.interrupted = options.interrupted ?? false;
    this.heard_audio_end_ms = options.heard_audio_end_ms ?? null;
    this.transcript_may_exceed_heard_audio = options.transcript_may_exceed_heard_audio ?? false;
    Object.freeze(this);
  }
}

export class RealtimeErrorEvent {
  readonly kind = "error" as const;
  readonly message: string;
  readonly category: RealtimeErrorCategory;
  readonly recoverable: boolean;
  readonly action: RealtimeErrorAction;
  readonly code: string | null;
  readonly param: string | null;
  readonly event_id: string | null;
  readonly raw: JSONMapping | null;
  readonly exc: unknown;

  constructor(options: {
    message: string;
    category: RealtimeErrorCategory;
    recoverable: boolean;
    action: RealtimeErrorAction;
    code?: string | null;
    param?: string | null;
    event_id?: string | null;
    raw?: JSONMapping | null;
    exc?: unknown;
  }) {
    this.message = options.message;
    this.category = options.category;
    this.recoverable = options.recoverable;
    this.action = options.action;
    this.code = options.code ?? null;
    this.param = options.param ?? null;
    this.event_id = options.event_id ?? null;
    this.raw = options.raw ?? null;
    this.exc = options.exc ?? null;
    Object.freeze(this);
  }
}

export class ProviderRawOutput {
  readonly kind = "provider.raw_output" as const;
  readonly event_type: string;
  readonly payload: JSONMapping;

  constructor(options: { event_type: string; payload: JSONMapping }) {
    this.event_type = options.event_type;
    this.payload = options.payload;
    Object.freeze(this);
  }
}

export type RealtimeOutputEvent =
  | RealtimeSessionStarted
  | RealtimeSessionUpdated
  | RealtimeSessionEnded
  | UserSpeechStarted
  | UserSpeechStopped
  | InputAudioCommitted
  | UserTranscriptDelta
  | UserTranscriptDone
  | UserTranscriptFailed
  | ResponseStarted
  | AssistantAudioDelta
  | AssistantAudioDone
  | AssistantTranscriptDelta
  | AssistantTranscriptDone
  | AssistantTextDelta
  | AssistantTextDone
  | ResponseDone
  | ResponseInterrupted
  | ConversationItemTruncated
  | RealtimeToolCallDelta
  | RealtimeToolCallRequested
  | RealtimeToolResultRecorded
  | HistorySeedApplied
  | SessionWriteBackEvent
  | RealtimeErrorEvent
  | ProviderRawOutput;
