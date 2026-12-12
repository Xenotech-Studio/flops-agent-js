import { describe, expect, it } from "vitest";
import {
  type Coalescer,
  FinishStreamChunk,
  InMemoryDatabase,
  InMemoryRunStore,
  type LLMStreamClient,
  LogWrite,
  LoopFinished,
  Query,
  RunStatus,
  Runtime,
  SessionRunActiveError,
  TextDelta,
  TextStreamChunk,
  ToolCallStreamChunk,
  ToolResult,
  ToolResultDelta,
  register_package_navigation,
} from "../src/index.js";

function scriptLLM(turns: Array<Array<import("../src/index.js").StreamChunk>>): LLMStreamClient {
  let i = 0;
  return {
    async acompletion() {
      const chunks = turns[i++] ?? [];
      return (async function* () {
        for (const c of chunks) yield c;
      })();
    },
  };
}

describe("Runtime and Runner end-to-end", () => {
  it("runs a multi-step tool loop with streaming tool deltas and persists to database", async () => {
    const db = new InMemoryDatabase();
    const runStore = new InMemoryRunStore();
    const llm = scriptLLM([
      [
        new ToolCallStreamChunk(0, { id: "tc1", name: "slow_echo", arguments_delta: '{"msg":"world"}' }),
        new FinishStreamChunk({ reason: "tool_calls" }),
      ],
      [new TextStreamChunk("Hello "), new TextStreamChunk("world!"), new FinishStreamChunk({ reason: "stop" })],
    ]);

    const slow_echo = async ({ msg, stream_sink }: { msg: string; stream_sink?: (d: Record<string, unknown>) => void }) => {
      stream_sink?.({ progress: 50 });
      return { echoed: msg };
    };

    const rt = new Runtime({
      llm,
      database: db,
      run_store: runStore,
      tools: [
        {
          schema: {
            type: "function",
            function: {
              name: "slow_echo",
              parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
            },
          },
          fn: slow_echo,
        },
      ],
    });

    const session = (await rt.load_session("conv-1", { owner_id: "u1" }))!;
    const run = rt.start(session, Query.text("say hi"));
    const events: unknown[] = [];
    for await (const d of run) {
      events.push(d.event);
    }

    expect(await run.wait()).toBe(RunStatus.DONE);
    expect(events.some((e) => e instanceof ToolResultDelta)).toBe(true);
    expect(events.some((e) => e instanceof ToolResult && e.name === "slow_echo")).toBe(true);
    expect(
      events
        .filter((e): e is TextDelta => e instanceof TextDelta)
        .map((e) => e.text)
        .join(""),
    ).toBe("Hello world!");
    expect(events.some((e) => e instanceof LoopFinished)).toBe(true);

    // Reload from DB and confirm persistence + active marker cleared
    const reloaded = (await rt.load_session("conv-1", { owner_id: "u1", create_if_missing: false }))!;
    expect(reloaded.length).toBe(4); // user, assistant(tool_calls), tool, assistant(final)
    expect(reloaded.meta["active_run_id"]).toBeUndefined();
  });

  it("supports Coalescer in-place LogWrite slot replacement and cursor reconnect", async () => {
    class RollingCoalescer implements Coalescer {
      private buf = "";
      feed(event: unknown): unknown[] {
        if (event instanceof TextDelta) {
          this.buf += event.text;
          return [new LogWrite(new TextDelta(this.buf), true)];
        }
        return [event];
      }
      flush(): unknown[] {
        return [];
      }
    }

    const store = new InMemoryRunStore();
    const rt = new Runtime({
      llm: scriptLLM([[new TextStreamChunk("A"), new TextStreamChunk("B"), new TextStreamChunk("C")]]),
      run_store: store,
      coalescer: () => new RollingCoalescer(),
    });
    const session = (await rt.load_session("conv-slot"))!;
    const run = rt.start(session, Query.text("go"));
    const liveCursors: number[] = [];
    for await (const d of run) {
      if (d.event instanceof TextDelta) liveCursors.push(d.cursor);
    }
    // While slot 0 is open, live cursor points at 0 so reconnect gets cumulative "ABC"
    expect(liveCursors).toEqual([0, 0, 0]);
    const replayed: unknown[] = [];
    for await (const d of run.subscribe(0)) {
      replayed.push(d.event);
    }
    const textFrames = replayed.filter((e): e is TextDelta => e instanceof TextDelta);
    expect(textFrames).toHaveLength(1);
    expect(textFrames[0]!.text).toBe("ABC");
  });

  it("rejects concurrent runs on the same session and supports package navigation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const rt = new Runtime({
      llm: {
        async acompletion() {
          return (async function* () {
            await gate;
            yield new TextStreamChunk("ok");
          })();
        },
      },
      database: new InMemoryDatabase(),
    });
    const session = (await rt.load_session("s-lock"))!;
    const run1 = rt.start(session, Query.text("first"));
    expect(() => rt.start(session, Query.text("second"))).toThrow(SessionRunActiveError);
    release();
    await run1.wait();

    // Package navigation
    rt.registry.register_package("/tools/extra", { name: "Extra", description: "extra" });
    rt.registry.register_tool("/tools/extra", "ping", { type: "function", function: { name: "ping" } }, () => "pong");
    register_package_navigation(rt.registry, {
      open_definition: { type: "function", function: { name: "open_pkg" } },
      close_definition: { type: "function", function: { name: "close_pkg" } },
    });
    const res = await rt.open_packages_async(session, ["/tools/extra"]);
    expect(res["success"]).toBe(true);
    expect(session.opened_packages).toEqual(["/tools/extra"]);
  });

  it("supports shutdown(), recover(), and with_overrides() sharing RunPool", async () => {
    const store = new InMemoryRunStore();
    const rt = new Runtime({ llm: scriptLLM([[]]), run_store: store, model: "m1" });
    const derived = rt.with_overrides({ model: "m2" });
    expect(derived.model).toBe("m2");
    expect(derived.runs).toBe(rt.runs);

    store.create_run("r-old", "u1", "s1");
    store.mark_interrupted("r-old");
    const resumed: string[] = [];
    const count = await rt.recover(async (meta) => {
      resumed.push(meta.run_id);
    });
    expect(count).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(resumed).toEqual(["r-old"]);
  });
});
