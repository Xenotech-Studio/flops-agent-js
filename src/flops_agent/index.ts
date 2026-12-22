/**
 * An installable runtime for service-oriented agents.
 *
 * Mirror of Python `flops_agent/__init__.py` (v0.3.0 public contract).
 */
export { OpenAIStreamClient, OpenAIHttpError } from "./providers/openai.js";
export type { OpenAIStreamClientOptions } from "./providers/openai.js";
export {
  OpenAIRealtimeClient,
  OpenAIRealtimeSession,
} from "./providers/openai_realtime.js";
export type {
  OpenAIRealtimeAPIMode,
  OpenAIRealtimeClientOptions,
  OpenAIRealtimeSessionOptions,
} from "./providers/openai_realtime.js";
export {
  QwenOmniRealtimeClient,
  QwenOmniRealtimeSession,
} from "./providers/qwen_omni_realtime.js";
export type {
  QwenOmniRealtimeClientOptions,
  QwenOmniRealtimeSessionOptions,
  QwenSessionSchemaMode,
  QwenToolSchemaMode,
} from "./providers/qwen_omni_realtime.js";

export {
  AssistantAudioDelta,
  AssistantAudioDone,
  AssistantTextDelta,
  AssistantTextDone,
  AssistantTranscriptDelta,
  AssistantTranscriptDone,
  AudioFormat,
  DuplicateToolResultError,
  HistoryFidelityWarning,
  HistoryReplayReport,
  HistorySeedApplied,
  InputAudioCommitted,
  InterruptionPolicy,
  PendingToolCall,
  RealtimeCallSummary,
  RealtimeCapabilities,
  RealtimeClient,
  RealtimeError,
  RealtimeErrorEvent,
  RealtimeErrorPolicy,
  RealtimeHistoryMessage,
  RealtimeHistorySeed,
  RealtimeHistoryToolCall,
  RealtimeHistoryToolResult,
  RealtimeSession,
  RealtimeSessionBridge,
  RealtimeSessionClosedError,
  RealtimeSessionConfig,
  RealtimeSessionEnded,
  RealtimeSessionStarted,
  RealtimeSessionState,
  RealtimeSessionStateError,
  RealtimeToolCallDelta,
  RealtimeToolCallRequested,
  RealtimeToolDefinition,
  RealtimeToolResultRecorded,
  RealtimeUnsupportedOperationError,
  ResponseDone,
  ResponseInterrupted,
  ResponseStarted,
  SessionWriteBackEvent,
  ToolResultDeliveryAmbiguousError,
  TranscriptionConfig,
  TurnDetectionConfig,
  UnknownToolCallError,
  UserSpeechStarted,
  UserSpeechStopped,
  UserTranscriptDelta,
  UserTranscriptDone,
  UserTranscriptFailed,
  WebSocketsTransportFactory,
  build_realtime_history_seed,
  format_history_as_instructions,
  tool_definitions_from_schemas,
} from "./realtime/index.js";
export type {
  RealtimeCloseReason,
  RealtimeHistoryItem,
  RealtimeInputEvent,
  RealtimeOutputEvent,
  RealtimeTransportFactory,
  RealtimeWebSocket,
} from "./realtime/index.js";

export {
  FinishStreamChunk,
  ProviderStreamChunk,
  ReasoningStreamChunk,
  TextStreamChunk,
  ToolCall,
  ToolCallStreamChunk,
  ToolFunction,
  ToolOutcome,
} from "./entities/contracts.js";
export type {
  DispatchRecord,
  JSONMapping,
  JSONScalar,
  JSONValue,
  OpenAIToolCall,
  StreamChunk,
  ToolArguments,
} from "./entities/contracts.js";

export type { SessionStore } from "./seams/session_store.js";

export {
  HistoryChanged,
  Cancelled,
  Error,
  LoopFinished,
  ProductEvent,
  ReasoningDelta,
  StepCompleted,
  Suspended,
  TextDelta,
  ToolCallArgsDelta,
  ToolCallReady,
  ToolCallStarted,
  ToolExecuting,
  ToolResult,
  ToolResultDelta,
  InteractionRequested,
  InteractionResolved,
  LLMStreamRetrying,
} from "./entities/events.js";
export type { AgentEvent } from "./entities/events.js";

export { DefaultToolExecutor } from "./seams/executor.js";
export type { ToolExecutor } from "./seams/executor.js";

export {
  ToolAction,
  ToolGate,
  TurnAction,
  TurnDecision,
  Interaction,
  InteractionKind,
  InteractionRequest,
  StepPlan,
  UNSET,
} from "./engine/interaction.js";

export type { LLMStreamClient } from "./seams/llm_client.js";
export { Agent } from "./entities/agent.js";
export type { AgentOptions, Memory } from "./entities/agent.js";

export { InMemoryDatabase, sync_session } from "./seams/database.js";
export type { Database } from "./seams/database.js";

export { MemoryInbox, isSteerableInbox } from "./seams/inbox.js";
export type { Inbox, SteerableInbox } from "./seams/inbox.js";

export { RunMeta, InMemoryRunStore } from "./seams/run_store.js";
export type { RunStore } from "./seams/run_store.js";

export {
  Verdict,
  VerdictHelper,
  parse_verdict,
  Rule,
  Review,
  scan,
  fallback_decision,
} from "./safety/index.js";
export type { Inspector } from "./safety/index.js";

export {
  Delivery,
  LogWrite,
  PassthroughCoalescer,
  Run,
  RunPool,
  RunStatus,
  SessionRunActiveError,
} from "./engine/execution.js";
export type { Coalescer } from "./engine/execution.js";

export { Contributor, Query } from "./entities/query.js";
export { Runtime, LLMStreamRetryPolicy } from "./engine/runtime.js";
export type { RuntimeOptions, LLMStreamRetryPolicyOptions } from "./engine/runtime.js";
export { Runner } from "./engine/runner.js";
export type { RunnerInitOptions, RunnerConstructor } from "./engine/runner.js";
export { StreamAccumulator } from "./engine/stream.js";
export { CancelledError } from "./engine/_async.js";

export { MessageNotFound, Session, TruncationNeedsConsent } from "./entities/session.js";
export type { MessageDict, SessionOptions } from "./entities/session.js";

export { DEFAULT_REGISTRY, ROUTE_EXECUTOR, ToolContext, ToolRegistry } from "./tools/registry.js";
export type { ToolRouter } from "./tools/registry.js";
export { register_on_executor_package } from "./tools/on_executor.js";
export { register_package_navigation } from "./tools/navigation.js";
export { register_ask_user_question } from "./tools/ask_user.js";

export { ExecutorLink, InMemoryDispatchLedger } from "./executor/index.js";
export type { DispatchLedger } from "./executor/index.js";

export {
  WIRE_TYPES,
  WireCodec,
  DEFAULT_CODEC,
  event_to_wire,
  to_sse,
  delivery_to_sse,
} from "./wire.js";

import * as crypto from "./crypto/index.js";
import * as executor from "./executor/index.js";
import * as realtime from "./realtime/index.js";
import * as tools from "./tools/index.js";

export { crypto, executor, realtime, tools };

export const __version__ = "0.3.0";

export const __all__: readonly string[] = [
  "OpenAIStreamClient",
  "Agent",
  "Memory",
  "Runtime",
  "Runner",
  "Session",
  "Run",
  "RunPool",
  "RunStatus",
  "SessionRunActiveError",
  "Delivery",
  "Coalescer",
  "PassthroughCoalescer",
  "LogWrite",
  "LLMStreamRetryPolicy",
  "StreamAccumulator",
  "Database",
  "RunStore",
  "InMemoryRunStore",
  "RunMeta",
  "InMemoryDatabase",
  "sync_session",
  "Inbox",
  "MemoryInbox",
  "HistoryChanged",
  "Verdict",
  "Rule",
  "Review",
  "Inspector",
  "scan",
  "fallback_decision",
  "Interaction",
  "InteractionKind",
  "StepPlan",
  "UNSET",
  "Query",
  "Contributor",
  "MessageNotFound",
  "TruncationNeedsConsent",
  "ToolFunction",
  "ToolCall",
  "OpenAIToolCall",
  "ToolArguments",
  "DispatchRecord",
  "TextStreamChunk",
  "ReasoningStreamChunk",
  "ToolCallStreamChunk",
  "FinishStreamChunk",
  "ProviderStreamChunk",
  "StreamChunk",
  "ToolOutcome",
  "AgentEvent",
  "TextDelta",
  "ReasoningDelta",
  "ToolCallStarted",
  "ToolCallArgsDelta",
  "ToolCallReady",
  "ToolExecuting",
  "ToolResultDelta",
  "ToolResult",
  "StepCompleted",
  "LoopFinished",
  "Suspended",
  "Cancelled",
  "Error",
  "ProductEvent",
  "WIRE_TYPES",
  "WireCodec",
  "DEFAULT_CODEC",
  "event_to_wire",
  "to_sse",
  "delivery_to_sse",
  "LLMStreamClient",
  "SessionStore",
  "ToolExecutor",
  "ToolContext",
  "ToolRegistry",
  "DEFAULT_REGISTRY",
  "register_package_navigation",
  "register_ask_user_question",
  "register_on_executor_package",
  "ROUTE_EXECUTOR",
  "ExecutorLink",
  "DispatchLedger",
  "InMemoryDispatchLedger",
  "InteractionResolved",
  "InteractionRequested",
  "InteractionRequest",
  "ToolGate",
  "ToolAction",
  "TurnDecision",
  "TurnAction",
  "OpenAIRealtimeClient",
  "OpenAIRealtimeSession",
  "QwenOmniRealtimeClient",
  "QwenOmniRealtimeSession",
  "RealtimeClient",
  "RealtimeSession",
  "RealtimeSessionState",
  "RealtimeSessionConfig",
  "RealtimeCapabilities",
  "RealtimeErrorPolicy",
  "AudioFormat",
  "TurnDetectionConfig",
  "TranscriptionConfig",
  "RealtimeToolDefinition",
  "tool_definitions_from_schemas",
  "InterruptionPolicy",
  "RealtimeSessionBridge",
  "PendingToolCall",
  "RealtimeCallSummary",
  "RealtimeHistorySeed",
  "RealtimeHistoryItem",
  "RealtimeHistoryMessage",
  "RealtimeHistoryToolCall",
  "RealtimeHistoryToolResult",
  "RealtimeWebSocket",
  "RealtimeTransportFactory",
  "WebSocketsTransportFactory",
  "HistoryReplayReport",
  "HistoryFidelityWarning",
  "build_realtime_history_seed",
  "format_history_as_instructions",
  "RealtimeError",
  "RealtimeSessionStateError",
  "RealtimeSessionClosedError",
  "RealtimeUnsupportedOperationError",
  "UnknownToolCallError",
  "DuplicateToolResultError",
  "ToolResultDeliveryAmbiguousError",
  "RealtimeInputEvent",
  "RealtimeOutputEvent",
  "RealtimeSessionStarted",
  "RealtimeSessionEnded",
  "UserSpeechStarted",
  "UserSpeechStopped",
  "InputAudioCommitted",
  "UserTranscriptDelta",
  "UserTranscriptDone",
  "UserTranscriptFailed",
  "ResponseStarted",
  "AssistantAudioDelta",
  "AssistantAudioDone",
  "AssistantTranscriptDelta",
  "AssistantTranscriptDone",
  "AssistantTextDelta",
  "AssistantTextDone",
  "ResponseDone",
  "ResponseInterrupted",
  "RealtimeToolCallDelta",
  "RealtimeToolCallRequested",
  "RealtimeToolResultRecorded",
  "HistorySeedApplied",
  "SessionWriteBackEvent",
  "RealtimeErrorEvent",
  "crypto",
  "executor",
  "realtime",
  "tools",
];
