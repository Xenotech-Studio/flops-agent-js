# `flops_agent_js`

Native TypeScript/JavaScript port of the Python [`flops_agent`](https://github.com/Xenotech-Studio/flops-agent) service-style agent kernel for runs, sessions, tools, streaming/SSE, suspension, cancellation, compaction, and recovery.

- **Published package vs. local source**: `flops_agent_js@0.3.0` is published on npm (current `package.json` version remains `0.3.0` until an explicit npm release). Local commits in this repository add full v0.4.0 kernel parity updates—including the `realtime` multimodal subsystem (native zero-dependency Node `>= 20` RFC 6455 WebSocket transport, OpenAI GA/Beta & Qwen-Omni adapters, `RealtimeSessionBridge`, history seeding), `_LazyHistory` lazy compaction preparation, `patch_session_meta`, `clear_session_suspended_if`, `user_soft_trim_exempt_field` / `user_soft_trim_exempt_predicate`, `tool_definitions` overrides, Python-identical `parameters_sha256` & float digests, async `Database` awaiting, and hardened cancellation/locking—that are **not yet published** in npm `0.3.0`.
- **Module layout & public contract**: mirrors Python `flops_agent` v0.4.0 (`crypto`, `engine`, `entities`, `executor`, `providers`, `realtime`, `safety`, `seams`, `tools`, `wire`, and top-level exports).
- **TypeScript declarations included**: built with `"strict": true` and ships compiled ES modules alongside `.d.ts` type definitions for root and subpath exports.
- **Zero runtime dependencies**: uses Node.js `>= 20.0.0` built-ins (`node:crypto`, `node:http`, `node:https`, `fetch`, `ReadableStream`).
- **Unified trilingual docs**: see [https://flops-agent.xenotech.studio/docs](https://flops-agent.xenotech.studio/docs) (Python / JS / Rust).

## Installation

```bash
npm install flops_agent_js
# or
yarn add flops_agent_js
```

## Runtime & Module Support

- **Node.js**: `>= 20.0.0`
- **TypeScript**: ships `.d.ts` declarations (`@types/node` recommended in TypeScript consumers because `crypto` declarations reference Node's `Buffer` and `node:crypto`).
- **Module format**: **ESM-only** (`"type": "module"`, `exports` defines `"import"` and `"types"`).
  - Use `import { ... } from "flops_agent_js"` (or subpath imports such as `"flops_agent_js/wire"`, `"flops_agent_js/crypto/aes"`, `"flops_agent_js/engine/compaction"`).
  - CommonJS callers should use dynamic `await import("flops_agent_js")` rather than `require("flops_agent_js")`.

## Quick Start

```ts
import {
  Agent,
  DefaultToolExecutor,
  InMemoryDatabase,
  InMemoryRunStore,
  Query,
  Runner,
  Runtime,
  TextDelta,
  TextStreamChunk,
  type LLMStreamClient,
  type StreamChunk,
} from "flops_agent_js";

class EchoClient implements LLMStreamClient {
  async acompletion(): Promise<AsyncIterable<StreamChunk>> {
    return (async function* () {
      yield new TextStreamChunk({ text: "Hello from flops_agent_js!" });
    })();
  }
}

const runtime = new Runtime({
  agent: new Agent(),
  llm: new EchoClient(),
  database: new InMemoryDatabase(),
  run_store: new InMemoryRunStore(),
  executor: new DefaultToolExecutor(),
  runner: Runner,
  model: "echo-model",
});

const session = await runtime.load_session("demo-1");
const run = runtime.start(session, Query.text("Hi"));

for await (const delivery of run) {
  if (delivery.event instanceof TextDelta) {
    process.stdout.write(delivery.event.text);
  }
}
```

## Parity & Differences vs. Python `flops_agent` v0.4.0

`flops_agent_js` aligns its module structure, public export names, wire/SSE vocabulary, and core execution semantics with Python `flops_agent` (published npm `0.3.0`, plus local source v0.4.0 kernel parity updates), with explicit TypeScript/Node.js adaptations rather than claiming identical Python syntax:

- **Options objects**: Python keyword-only arguments are represented as trailing options objects with matching `snake_case` keys.
- **Type-only protocol exports**: 20 Python `Protocol`/`TypedDict`/type-alias names in `__all__` (`AgentEvent`, `Coalescer`, `Database`, `DispatchLedger`, `DispatchRecord`, `Inbox`, `Inspector`, `LLMStreamClient`, `Memory`, `OpenAIToolCall`, `RealtimeHistoryItem`, `RealtimeInputEvent`, `RealtimeOutputEvent`, `RealtimeTransportFactory`, `RealtimeWebSocket`, `RunStore`, `SessionStore`, `StreamChunk`, `ToolArguments`, `ToolExecutor`) are TypeScript type-only exports (erased at JS runtime); explicit runtime guards such as `isSteerableInbox` are provided where needed.
- **Runtime primitives**: `WIRE_TYPES` is a `Map`, binary data uses `Uint8Array`/`Buffer`, `OpenAIStreamClient` uses native Node 20 `fetch` + `ReadableStream` (instead of `httpx`), `Verdict.parse` is exposed as `parse_verdict` / `VerdictHelper.parse`, and `export class Error` matches Python's event class name (alias as `import { Error as ErrorEvent }` if desired).
- **Compaction history slicing**: `project()`, `choose_recent_boundary()`, and `plan()` share a single `_LazyHistory` view so each stored message is prepared at most once (`<= N` calls), matching Python v0.4.0.

See [docs/parity-matrix.md](./docs/parity-matrix.md) for the complete module-by-module mapping and adaptation list.

## Development Scripts

```bash
yarn install
yarn typecheck
yarn build
yarn test
```

## License

MIT License — Copyright (c) 2026 Xenotech Studio. See [LICENSE](./LICENSE).
