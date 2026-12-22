import { describe, expect, it } from "vitest";
import {
  Agent,
  CancelledError,
  FinishStreamChunk,
  InMemoryDatabase,
  InMemoryRunStore,
  Query,
  RunMeta,
  RunStatus,
  Runtime,
  Session,
  TextStreamChunk,
  ToolCallStreamChunk,
  ToolRegistry,
  ToolResult,
} from "../src/index.js";
import type { Database, LLMStreamClient, RunStore, StreamChunk } from "../src/index.js";
import { CompactionPolicy, ProjectionConfig } from "../src/flops_agent/engine/compaction.js";
import {
  initial_state,
  message_digest,
  parameters,
  project,
} from "../src/flops_agent/engine/stable_compaction.js";
import { AsyncLock } from "../src/flops_agent/engine/_async.js";

describe("Round-2 regressions & JS v0.4.0 parity", () => {
  it("JS N1: message_digest never collides integer fields with float parameter formatting", () => {
    // Integer key named "safety_margin" inside hashed content MUST serialize as `2`, NOT `2.0`
    const mdInt = message_digest({ role: "user", content: [{ type: "data", safety_margin: 2 }] });
    // Exact Python hashlib.sha256(b'{"content":[{"safety_margin":2,"type":"data"}],"role":"user"}')
    expect(mdInt).toBe("2a7dab79e6092ff296aec04f7c63081adb302d50b577f251a11b4a7328c18c17");
    // Verify parameters() still formats floats like Python (e.g. 2.0 -> 2.0)
    const params = parameters(new ProjectionConfig({ safety_margin: 2.0 }), new CompactionPolicy());
    expect((params["projection"] as Record<string, unknown>)["safety_margin"]).toBe(2);
  });

  it("JS N2A & N2B: cancellation produces zero unhandledRejection and aborts hanging acompletion", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const hangingLlm: LLMStreamClient = {
        acompletion() {
          return new Promise(() => {
            // Never resolves — simulates hung upstream TCP connection
          });
        },
      };
      const rt = new Runtime({ llm: hangingLlm, agent: new Agent({ instructions: "hi" }) });
      const run = rt.start(new Session("s_hang"), new Query({ content: "hello" }));
      await new Promise((r) => setTimeout(r, 20));
      await run.stop();
      const status = await Promise.race([
        run.wait(),
        new Promise<string>((r) => setTimeout(() => r("TIMEOUT"), 1000)),
      ]);
      expect(status).toBe(RunStatus.STOPPED);
      await new Promise((r) => setTimeout(r, 30));
      expect(rejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("JS N3: _spawn_stop_watcher does not leak run.wait() waiters across poll ticks", async () => {
    let pollCount = 0;
    const store = new InMemoryRunStore();
    const origStopReq = store.stop_requested.bind(store);
    store.stop_requested = (rid: string) => {
      pollCount += 1;
      if (pollCount >= 6) {
        return true;
      }
      return origStopReq(rid);
    };
    const slowLlm: LLMStreamClient = {
      async acompletion() {
        async function* gen(): AsyncIterableIterator<StreamChunk> {
          await new Promise((r) => setTimeout(r, 200));
          yield new TextStreamChunk("hi");
          yield new FinishStreamChunk("stop");
        }
        return gen();
      },
    };
    const rt = new Runtime({ llm: slowLlm, run_store: store });
    rt.stop_poll_interval = 0.005;
    const run = rt.start(new Session("s_poll"), new Query({ content: "test" }));
    const status = await run.wait();
    expect(status).toBe(RunStatus.STOPPED);
    expect(pollCount).toBeGreaterThanOrEqual(6);
  });

  it("JS N4: AsyncLock supports AbortSignal and async RunStore works end-to-end", async () => {
    const lock = new AsyncLock();
    const release = await lock.acquire();
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("aborted")), 15);
    await expect(lock.acquire(ac.signal)).rejects.toBeInstanceOf(CancelledError);
    release();

    // Async RunStore implementation (every method returns a Promise)
    const inner = new InMemoryRunStore();
    const asyncStore: RunStore = {
      create_run: async (rid, oid, sid) => inner.create_run(rid, oid, sid),
      append_chunks: async (rid, parts) => inner.append_chunks(rid, parts),
      replace_chunk: async (rid, i, p) => inner.replace_chunk(rid, i, p),
      mark_finished: async (rid, st) => inner.mark_finished(rid, st),
      mark_interrupted: async (rid) => inner.mark_interrupted(rid),
      request_stop: async (rid) => inner.request_stop(rid),
      stop_requested: async (rid) => inner.stop_requested(rid),
      list_active_run_ids: async () => inner.list_active_run_ids(),
      mark_resuming: async (rid) => inner.mark_resuming(rid),
      delete_run: async (rid) => inner.delete_run(rid),
      get_meta: async (rid) => inner.get_meta(rid),
      get_latest_run_id: async (oid, sid) => inner.get_latest_run_id(oid, sid),
      buffer_range: async (rid, start) => inner.buffer_range(rid, start),
      buffer_len: async (rid) => inner.buffer_len(rid),
      record_dispatch: async (rid, tcid, rec) => inner.record_dispatch(rid, tcid, rec),
      pending_dispatches: async (rid) => inner.pending_dispatches(rid),
      clear_dispatches: async (rid) => inner.clear_dispatches(rid),
    };
    const llm: LLMStreamClient = {
      async acompletion() {
        async function* gen(): AsyncIterableIterator<StreamChunk> {
          yield new TextStreamChunk("async store ok");
          yield new FinishStreamChunk("stop");
        }
        return gen();
      },
    };
    const rt = new Runtime({ llm, run_store: asyncStore });
    const run = rt.start(new Session("s_async_store"), new Query({ content: "ping" }));
    const st = await run.wait();
    expect(st).toBe(RunStatus.DONE);
    const meta = await asyncStore.get_meta(run.id);
    expect(meta?.status).toBe("done");
    expect(await rt.active_run_async("s_async_store")).toBeNull();
    // Sync helper rejects async RunStore loudly instead of silently coercing Promise
    expect(() => rt.active_run("s_async_store")).toThrow(TypeError);

    // Sync database helper rejects async Database loudly
    const asyncDb: Database = {
      load_meta: async () => null,
      load_messages: async () => [],
      count_messages: async () => 0,
      append_messages: async () => {},
      truncate_messages: async () => {},
      patch_meta: async () => {},
      create_session: async () => {},
    };
    const rtDb = new Runtime({ database: asyncDb });
    expect(() => rtDb.save_session_sync(new Session("x"))).toThrow(TypeError);
  });

  it("JS N5: positional Python-style tool handlers unpack named kwargs and ignore comment stream_sink", async () => {
    function get_weather(city: string, unit = "celsius") {
      return `Weather in ${city} (${unit})`;
    }
    function echo_keys(args: Record<string, unknown> /* stream_sink */) {
      return Object.keys(args);
    }

    let step = 0;
    const llm: LLMStreamClient = {
      async acompletion() {
        step += 1;
        async function* gen(): AsyncIterableIterator<StreamChunk> {
          if (step === 1) {
            yield new ToolCallStreamChunk(0, {
              id: "c1",
              name: "get_weather",
              arguments_delta: '{"city":"Tokyo","unit":"fahrenheit"}',
            });
            yield new ToolCallStreamChunk(1, {
              id: "c2",
              name: "echo_keys",
              arguments_delta: '{"x":1}',
            });
            yield new FinishStreamChunk("tool_calls");
          } else {
            yield new TextStreamChunk("done");
            yield new FinishStreamChunk("stop");
          }
        }
        return gen();
      },
    };

    const rt = new Runtime({ llm, tools: [get_weather, echo_keys] });
    const session = new Session("s_tools");
    const run = rt.start(session, new Query({ content: "check" }));
    const results: Array<[string, unknown]> = [];
    for await (const d of run) {
      if (d.event instanceof ToolResult) {
        results.push([d.event.name, d.event.result]);
      }
    }
    expect(results).toEqual([
      ["get_weather", "Weather in Tokyo (fahrenheit)"],
      ["echo_keys", ["x"]],
    ]);
  });

  it("JS _LazyHistory: project() only prepares tail messages, not earlier sealed prefix messages", () => {
    const cfg = new ProjectionConfig();
    const policy = new CompactionPolicy();
    const messages = [
      { id: "m0", role: "user", content: "old 0" },
      { id: "m1", role: "assistant", content: "old 1" },
      { id: "m2", role: "user", content: "old 2" },
      { id: "m3", role: "assistant", content: "old 3" },
      { id: "m4", role: "user", content: "recent 4" },
      { id: "m5", role: "assistant", content: "recent 5" },
    ];
    const state = initial_state(cfg, policy, messages, null, {
      format_metadata: () => "",
      identity_field: "id",
    });
    // Simulate compacted state with tail_start = 4
    state["tail_start"] = 4;
    const preparedIds: string[] = [];
    const proj = project(cfg, messages, null, state, {
      format_metadata: () => "",
      check_history: false,
      prepare_message: (m) => {
        preparedIds.push(String(m["id"]));
        return { ...m };
      },
    });
    expect(proj.messages).toHaveLength(2);
    expect(preparedIds).toEqual(["m4", "m5"]);
  });
});
