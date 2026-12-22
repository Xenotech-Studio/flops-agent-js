/**
 * Realtime model abstractions, bidirectional events, history seeding, and
 * session write-back bridge for `flops_agent_js`.
 *
 * Mirror of Python `flops_agent/realtime/__init__.py` (all 98 exports).
 */
export {
  DuplicateToolResultError,
  PendingToolCall,
  RealtimeCallSummary,
  RealtimeSessionBridge,
  ToolResultDeliveryAmbiguousError,
  UnknownToolCallError,
} from "./bridge.js";
export type {
  BridgeStartOptions,
  PendingToolCallOptions,
  RealtimeCallSummaryOptions,
  RealtimeSessionBridgeOptions,
} from "./bridge.js";

export {
  RealtimeClient,
  RealtimeError,
  RealtimeSession,
  RealtimeSessionClosedError,
  RealtimeSessionState,
  RealtimeSessionStateError,
  RealtimeUnsupportedOperationError,
  WebSocketsTransportFactory,
} from "./client.js";
export type {
  RealtimeTransportFactory,
  RealtimeWebSocket,
} from "./client.js";

export {
  AudioFormat,
  ErrorClassification,
  InterruptionPolicy,
  RealtimeCapabilities,
  RealtimeErrorPolicy,
  RealtimeSessionConfig,
  RealtimeToolDefinition,
  TranscriptionConfig,
  TurnDetectionConfig,
  tool_definitions_from_schemas,
} from "./config.js";
export type {
  AudioEncoding,
  HistoryInjectionStrategy,
  OutputModality,
  RealtimeErrorAction,
  RealtimeErrorCategory,
  TurnDetectionMode,
} from "./config.js";

export {
  AssistantAudioDelta,
  AssistantAudioDone,
  AssistantAudioTruncateInput,
  AssistantTextDelta,
  AssistantTextDone,
  AssistantTranscriptDelta,
  AssistantTranscriptDone,
  ConversationItemTruncated,
  HistoryItemInject,
  HistorySeedApplied,
  InputAudioAppend,
  InputAudioClear,
  InputAudioCommit,
  InputAudioCommitted,
  InputImageAppend,
  InputTextMessage,
  OutputAudioClearInput,
  ProviderRawInput,
  ProviderRawOutput,
  RealtimeErrorEvent,
  RealtimeSessionEnded,
  RealtimeSessionStarted,
  RealtimeSessionUpdated,
  RealtimeToolCallDelta,
  RealtimeToolCallRequested,
  RealtimeToolResultRecorded,
  ResponseCancelInput,
  ResponseCreateInput,
  ResponseDone,
  ResponseInterrupted,
  ResponseStarted,
  SessionUpdateInput,
  SessionWriteBackEvent,
  ToolResultInput,
  UserSpeechStarted,
  UserSpeechStopped,
  UserTranscriptDelta,
  UserTranscriptDone,
  UserTranscriptFailed,
} from "./events.js";
export type {
  RealtimeCloseReason,
  RealtimeInputEvent,
  RealtimeOutputEvent,
  SessionWriteBackOperation,
  SessionWriteBackRecordKind,
  TranscriptFidelity,
} from "./events.js";

export {
  REALTIME_META_KEY,
  HistoryFidelityWarning,
  HistoryReplayReport,
  RealtimeHistoryMessage,
  RealtimeHistorySeed,
  RealtimeHistoryToolCall,
  RealtimeHistoryToolResult,
  build_realtime_history_seed,
  format_history_as_instructions,
  make_assistant_tool_calls_message,
  make_assistant_transcript_message,
  make_realtime_external_id,
  make_tool_result_message,
  make_user_audio_placeholder_message,
  make_user_transcript_message,
  tool_call_from_realtime,
} from "./history.js";
export type {
  DanglingToolCallPolicy,
  HistoryFidelityCode,
  HistoryReplayMode,
  RealtimeHistoryItem,
  WriteBackFidelity,
} from "./history.js";
