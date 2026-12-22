# `flops_agent_js` ↔ Python `flops_agent` v0.3.0 Parity Matrix

This document records the 1:1 structural, API, behavioral, and runtime-adaptation mapping between Python `flops_agent` v0.3.0 ([Xenotech-Studio/flops-agent](https://github.com/Xenotech-Studio/flops-agent), `src/flops_agent`) and native TypeScript `flops_agent_js` (`src/flops_agent`).

## 1. Directory & Module Mapping (1:1)

| Python Module (`src/flops_agent/...`) | TypeScript Module (`src/flops_agent/...`) | Status | Notes |
|---|---|---|---|
| `__init__.py` | `index.ts` (re-exported by `src/index.ts`) | Complete | Exact `__all__` export surface & `__version__ = "0.3.0"` |
| `wire.py` | `wire.ts` | Complete | `WIRE_TYPES` (`Map`), `WireCodec`, `DEFAULT_CODEC`, `event_to_wire`, `to_sse`, `delivery_to_sse` |
| `crypto/__init__.py` | `crypto/index.ts` | Complete | Pure primitives only; zero product dependencies or global key state |
| `crypto/aes.py` | `crypto/aes.ts` | Complete | `node:crypto` AES-256-GCM (`nonce \|\| ct \|\| tag`), wire-compatible with Python `cryptography` |
| `crypto/field_crypto.py` | `crypto/field_crypto.ts` | Complete | `FieldPair`, `encrypt_fields_for_storage`, `decrypt_fields_for_use`, `merge_preexisting_ciphertext` |
| `crypto/transport.py` | `crypto/transport.ts` | Complete | `TransportKey`, `TransportError`, RSA-OAEP-SHA256 (`>= 2048` bit validation) |
| `entities/__init__.py` | `entities/index.ts` | Complete | Re-exports domain contract classes & types |
| `entities/agent.py` | `entities/agent.ts` | Complete | `Agent`, `Memory`, `persona`, `recall`, `schedule_remember` |
| `entities/contracts.py` | `entities/contracts.ts` | Complete | `ToolFunction`, `ToolCall`, `OpenAIToolCall`, `StreamChunk` variants, `ToolOutcome` |
| `entities/events.py` | `entities/events.ts` | Complete | All 18 event classes (`TextDelta`..`ProductEvent`, including `Error`, `LLMStreamRetrying`, `HistoryChanged`) |
| `entities/query.py` | `entities/query.ts` | Complete | `Contributor`, `Query` (`text`, `answer`, `event`, `is_empty`, `is_user_initiated`) |
| `entities/session.py` | `entities/session.ts` | Complete | `Session`, `MessageNotFound`, `TruncationNeedsConsent`, companions, rewind, title, package replay |
| `executor/__init__.py` | `executor/index.ts` | Complete | Re-exports `protocol`, `ExecutorLink`, `DispatchLedger`, `InMemoryDispatchLedger`, `default_translate` |
| `executor/protocol.py` | `executor/protocol.ts` | Complete | Exact wire constants (`AUTH`..`RESULT_ACK`) and message builders |
| `executor/link.py` | `executor/link.ts` | Complete | `ExecutorLink`, `DispatchLedger`, `InMemoryDispatchLedger`, streaming, dedup, parking, resume |
| `providers/__init__.py` | `providers/index.ts` | Complete | Re-exports `OpenAIStreamClient`, `OpenAIRealtimeClient`, `QwenOmniRealtimeClient` |
| `providers/openai.py` | `providers/openai.ts` | Complete | Native Node 20 `fetch` + `ReadableStream` SSE parser; supports `reasoning_content`, `tool_calls`, `usage`, `OpenAIHttpError` |
| `providers/_realtime_wire.py` | `providers/_realtime_wire.ts` | Complete | `OpenAIDialectDecoder`, `append_query_param`, `merge_headers`, `b64_encode`/`b64_decode` |
| `providers/openai_realtime.py` | `providers/openai_realtime.ts` | Complete | `OpenAIRealtimeClient`, `OpenAIRealtimeSession` (GA & Beta wire modes, capabilities, encoders) |
| `providers/qwen_omni_realtime.py` | `providers/qwen_omni_realtime.ts` | Complete | `QwenOmniRealtimeClient`, `QwenOmniRealtimeSession` (flat & nested schemas, JPEG/audio-before-image guards) |
| `realtime/*` | `realtime/{config,events,history,client,bridge,index}.ts` | Complete | Full v0.4.0 realtime subsystem (all 42 top-level & 98 subpackage exports, `RealtimeSessionBridge`, history seeding/fidelity, atomic tool pairing, barge-in, `WebSocketsTransportFactory`) |
| `safety/__init__.py` | `safety/index.ts` | Complete | Re-exports safety review types and helpers |
| `safety/inspector.py` | `safety/inspector.ts` | Complete | `Verdict`, `Rule`, `Review`, `Inspector`, `scan`, `fallback_decision` |
| `seams/__init__.py` | `seams/index.ts` | Complete | Re-exports seam protocols and reference in-memory implementations |
| `seams/compaction_store.py` | `seams/compaction_store.ts` | Complete | `CompactionRecord`, `CompactionStore`, `ContextGenerationStore`, `InMemoryCompactionStore` |
| `seams/database.py` | `seams/database.ts` | Complete | `Database`, `InMemoryDatabase`, `sync_session` |
| `seams/executor.py` | `seams/executor.ts` | Complete | `ToolExecutor`, `DefaultToolExecutor` |
| `seams/inbox.py` | `seams/inbox.ts` | Complete | `Inbox`, `SteerableInbox`, `MemoryInbox` |
| `seams/llm_client.py` | `seams/llm_client.ts` | Complete | `LLMStreamClient` |
| `seams/run_store.py` | `seams/run_store.ts` | Complete | `RunStore`, `RunMeta`, `InMemoryRunStore` |
| `seams/session_store.py` | `seams/session_store.ts` | Complete | `SessionStore` |
| `tools/__init__.py` | `tools/index.ts` | Complete | Re-exports registry, dispatch, schema, built-in tools |
| `tools/ask_user.py` | `tools/ask_user.ts` | Complete | `ASK_USER_QUESTION_DEF`, `normalize_questions`, `register_ask_user_question` |
| `tools/dispatch.py` | `tools/dispatch.ts` | Complete | `dispatch_tool` (package gate → route → invoke) |
| `tools/navigation.py` | `tools/navigation.ts` | Complete | `register_package_navigation` |
| `tools/on_executor.py` | `tools/on_executor.ts` | Complete | `PACKAGE_PATH`, `BASIC_PATH`, `BASIC_TOOLS`, `BASIC_TOOL_REQUIRES`, `register_on_executor_package` |
| `tools/registry.py` | `tools/registry.ts` | Complete | `ToolContext`, `ToolRegistry`, `ToolRouter`, `kwargs_adapter`, `DEFAULT_REGISTRY`, `ROUTE_EXECUTOR` |
| `tools/schema.py` | `tools/schema.ts` | Complete | `normalize_tools`, `schema_from_callable`, `parse_tool_arguments`, `repair_unquoted_json_values`, `json_brackets_balanced` |
| `engine/__init__.py` | `engine/index.ts` | Complete | Re-exports engine classes |
| `engine/stream.py` | `engine/stream.ts` | Complete | `StreamAccumulator` (including strict runtime `StreamChunk` type guard) |
| `engine/interaction.py` | `engine/interaction.ts` | Complete | `Interaction`, `InteractionKind`, `InteractionRequest`, `StepPlan`, `ToolGate`, `ToolAction`, `TurnDecision`, `TurnAction`, `UNSET` |
| `engine/execution.py` | `engine/execution.ts` | Complete | `Run`, `RunPool`, `RunStatus`, `Delivery`, `LogWrite`, `Coalescer`, `PassthroughCoalescer`, `SessionRunActiveError` |
| `engine/runtime.py` | `engine/runtime.ts` | Complete | `Runtime`, `LLMStreamRetryPolicy` |
| `engine/runner.py` | `engine/runner.ts` | Complete | `Runner` (full lifecycle, steer, silent-reply rescue, mid-stream retry, failure recovery, dispatch resume, cancel settlement) |
| `engine/compaction.py` | `engine/compaction.ts` | Complete | `ProjectionConfig`, `CompactionPolicy`, `ContextProjection`, `build_context_projection`, `quality_gate_*`, `repair_active`, `plan_new_compaction` |
| `engine/stable_compaction.py` | `engine/stable_compaction.ts` | Complete | Generation-scoped projection, v1/v2/v3 identity chain digests, `adopt_identity`, `reanchor_state`, `rebase_state`, `next_generation`, `fold_summary_on_context_overflow` |
| *(Python stdlib `asyncio`)* | `engine/_async.ts` | Runtime Adaptation | Internal `AsyncLock`, `AsyncEvent`, `AsyncQueue`, `CancellableTask`, `CancelledError` |

## 2. Language & Runtime Adaptations (Python → TypeScript)

| Python Language Feature | TypeScript / JS Equivalent | Rationale |
|---|---|---|
| Keyword-only parameters (`*, foo=..., bar=...`) | Trailing options object (`options?: { foo?: ...; bar?: ... }`) with exact `snake_case` keys | JS has no native keyword arguments; trailing options objects preserve exact parameter names and order. |
| `**kwargs` in `acompletion(**request)` / `with_overrides(**kwargs)` | Plain `Record<string, unknown>` object parameter | Standard JS idiom; preserves arbitrary provider kwargs. |
| `Protocol` & `@runtime_checkable` | TypeScript `interface` + runtime duck-type guard (e.g. `isSteerableInbox`) | Interfaces are erased at runtime; explicit guards preserve runtime checks. |
| `asyncio.Lock` / `Event` / `Queue` / `Task.cancel()` / `CancelledError` | `AsyncLock`, `AsyncEvent`, `AsyncQueue`, `CancellableTask` (backed by `AbortController`), `CancelledError` in `engine/_async.ts` | JS Promises are not natively cancellable; `AbortSignal` + `CancellableTask` preserves cancellation & settlement semantics. |
| `asyncio.to_thread(db.method, ...)` | Per-session `AsyncLock` + `Promise.resolve(db.method(...))` | Node.js is single-threaded; both sync and async-returning `Database`/`RunStore` implementations are supported while preserving per-session serialization. |
| `bytes` / `bytearray` | `Uint8Array` / Node `Buffer` | Binary data representation in Node.js; runtime `instanceof Uint8Array` checks preserved. |
| `dict[Type, str]` (`WIRE_TYPES`) | `Map<EventConstructor, string>` | JS objects only have string/symbol keys; `Map` supports class constructors as keys identically to Python. |
| `inspect.signature(fn)` & `kwargs_adapter` | Balanced-paren comment/string-aware signature parsing (`parse_callable_signature`) supporting positional `(city, unit = "c")`, destructured `({ city })`, and `(args, ctx)` handlers | Preserves Python-style positional tool handlers alongside JS destructured & `(args, ctx)` idioms. |
| `unicodedata.name()` in `abbreviate_repeated_summary_lines` | ES2020 Unicode Script property regex (`\p{Script=Han}`, etc.) | Native JS engine Unicode database without external dependencies. |
| `httpx` in `OpenAIStreamClient` | Native Node.js 20 `fetch` + `ReadableStream` | Zero external runtime dependencies while speaking the exact OpenAI SSE wire protocol. |
| `len(session)` / `len(run_pool)` | `session.length` / `run_pool.size` & `run_pool.length` | JS has no `__len__` dunder protocol. |
| `async for delivery in run:` | `for await (const delivery of run)` via `[Symbol.asyncIterator]()` | Direct 1:1 async iteration protocol. |
| `class Error` event name | `export class Error` in `entities/events.ts` (referencing `globalThis.Error` internally) | Preserves exact Python export name; consumers can alias `import { Error as ErrorEvent } from "flops_agent_js"`. |
| `Verdict.parse(raw)` on `str, Enum` | `parse_verdict(raw)` and `VerdictHelper.parse(raw)` | TS `enum` cannot declare static methods directly; `VerdictHelper` attaches `.parse()`. |
| `_LazyHistory` lazy slicing proxy | `_LazyHistory` + JS `Proxy` lazy read view in `stable_compaction.ts` | Prepares only `ready_from..end` upfront and caches earlier rows on demand (tool-name lookup / reinjection), matching Python `_LazyHistory`. |

## 3. Python v0.4.0 Parity Status & Release Boundary

Local commits on top of the published npm package `flops_agent_js@0.3.0` achieve full v0.4.0 parity with Python `flops-agent`:
- Added `Runtime.patch_session_meta(session, patch, { keys })` and `Runtime.clear_session_suspended_if(session, predicate, { keys })` inside the per-session serialized I/O lane, with shared lock maps across `with_overrides()` when `database` is unchanged and idle-lock eviction.
- Added async-returning `Database` & `RunStore` (`MaybePromise<T>`) awaiting across `Runtime`, `Run`, and `Runner` (with loud `TypeError` guards on sync helpers), plus `AbortSignal` support on `AsyncLock.acquire`.
- Added `ProjectionConfig.user_soft_trim_exempt_field` (default `"isMeta"`), `user_soft_trim_exempt_predicate`, v0.3.0 rollback-compatible `parameters()` omission, strict `frozen_config()` validation, `_LazyHistory` lazy-prepare proxy, and Python-exact `parameters_sha256` / `message_digest` parity.
- Added validated `tool_definitions` overrides with deep-copying in `register_on_executor_package`, and positional Python-style tool handler unpacking.
- Added the complete native `realtime` subsystem (`OpenAIRealtimeClient`, `QwenOmniRealtimeClient`, `RealtimeSessionBridge`, history seeding/fidelity, `WebSocketsTransportFactory`, and all 42 top-level / 98 subpackage exports) verified by offline wire-protocol tests (`tests/test_realtime.test.ts`).
- **Release boundary**: npm currently publishes `flops_agent_js@0.3.0`; v0.4.0 additions live on the local branch until explicitly published.
