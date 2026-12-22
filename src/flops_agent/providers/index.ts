/**
 * Batteries included: ready-to-use seam implementations with optional dependencies.
 */
export { OpenAIStreamClient, OpenAIHttpError, _chunks_from_json } from "./openai.js";
export type { OpenAIStreamClientOptions } from "./openai.js";

export {
  DEFAULT_OPENAI_REALTIME_URL,
  OpenAIRealtimeClient,
  OpenAIRealtimeSession,
  encode_openai_history_item,
  encode_openai_session_update,
  openai_realtime_capabilities,
} from "./openai_realtime.js";
export type {
  OpenAIRealtimeAPIMode,
  OpenAIRealtimeClientOptions,
  OpenAIRealtimeSessionOptions,
} from "./openai_realtime.js";

export {
  DEFAULT_QWEN_OMNI_REALTIME_URL,
  DEFAULT_QWEN_TRANSCRIPTION_MODEL,
  QWEN_MAX_IMAGE_BASE64_BYTES,
  QwenOmniRealtimeClient,
  QwenOmniRealtimeSession,
  encode_qwen_history_item,
  encode_qwen_session_update,
  qwen_omni_realtime_capabilities,
} from "./qwen_omni_realtime.js";
export type {
  QwenOmniRealtimeClientOptions,
  QwenOmniRealtimeSessionOptions,
  QwenSessionSchemaMode,
  QwenToolSchemaMode,
} from "./qwen_omni_realtime.js";
