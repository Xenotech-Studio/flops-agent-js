/**
 * Executable acceptance tests mirroring EVERY code example in the flops-agent
 * documentation (01 through 07, connect-model, context-window, long-term-memory,
 * customize-runner). Any API or runtime gap surfaced by the docs fails here.
 */
import { describe, expect, it } from "vitest";
import {
  Agent,
  DefaultToolExecutor,
  Error as ErrorEvent,
  InMemoryDatabase,
  InMemoryRunStore,
  type LLMStreamClient,
  type Memory,
  Query,
  Runner,
  Runtime,
  Session,
  type StreamChunk,
  TextDelta,
  TextStreamChunk,
  ToolCallStreamChunk,
  ToolGate,
  ToolResult,
} from "../src/index.js";

describe("documentation examples executable verification", () => {
  it("01-quick-start: first app with get_weather and PseudoLLMStreamClient", async () => {
    function get_weather({ city }: { city: string }): string {
      return `${city}: sunny`;
    }

    class PseudoLLMStreamClient implements LLMStreamClient {
      async acompletion(kwargs: Record<string, unknown>): Promise<AsyncIterable<StreamChunk>> {
        const messages = kwargs["messages"] as Array<Record<string, unknown>>;
        return (async function* () {
          const last = messages[messages.length - 1]!;
          if (last["role"] === "tool") {
            yield new TextStreamChunk({ text: `Result: ${last["content"]}` });
          } else {
            yield new ToolCallStreamChunk({
              index: 0,
              id: "weather-1",
              name: "get_weather",
              arguments_delta: '{"city": "Asgard"}',
            });
          }
        })();
      }
    }

    const runtime = new Runtime({
      agent: new Agent(),
      llm: new PseudoLLMStreamClient(),
      tools: [get_weather],
      database: new InMemoryDatabase(),
      run_store: new InMemoryRunStore(),
      executor: new DefaultToolExecutor(),
      runner: Runner,
      model: "scripted-model",
    });

    const session = await runtime.load_session("my-first-app");
    const run = runtime.start(session, Query.text("Please check the weather in Asgard"));
    const lines: string[] = [];
    for await (const delivery of run) {
      const event = delivery.event;
      if (event instanceof ToolResult) {
        lines.push(`Tool result: ${event.result}`);
      } else if (event instanceof TextDelta) {
        lines.push(`Model reply: ${event.text}`);
      }
    }

    expect(lines).toEqual(["Tool result: Asgard: sunny", "Model reply: Result: Asgard: sunny"]);
  });

  it("02-core-concepts: two turns in one conversation", async () => {
    const replies = ["I have recorded your name.", "Hello, Ming."];
    let turn = 0;
    const llm: LLMStreamClient = {
      async acompletion() {
        const text = replies[turn++] ?? "";
        return (async function* () {
          yield new TextStreamChunk(text);
        })();
      },
    };
    const runtime = new Runtime({ llm, database: new InMemoryDatabase() });
    for (const text of ["My name is Ming", "Please use my name"]) {
      const session = await runtime.load_session("demo", { owner_id: "local-user" });
      const run = runtime.start(session, Query.text(text));
      for await (const _ of run.subscribe()) {
        // consume
      }
      expect(await run.wait()).toBe("done");
    }
    const session = await runtime.load_session("demo", { owner_id: "local-user" });
    expect(session.messages.map((m) => m["role"])).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("03-streaming-and-sse: start, step away, replay from cursor, and continue", async () => {
    class ProgressLLM implements LLMStreamClient {
      async acompletion(): Promise<AsyncIterable<StreamChunk>> {
        return (async function* () {
          for (const text of ["First part. ", "Second part."]) {
            await new Promise((r) => setTimeout(r, 10));
            yield new TextStreamChunk({ text });
          }
        })();
      }
    }

    const runtime = new Runtime({
      llm: new ProgressLLM(),
      model: "offline-demo",
      database: new InMemoryDatabase(),
      run_store: new InMemoryRunStore(),
    });
    const session = await runtime.load_session("scheduling-demo");
    const run = runtime.start(session, Query.text("Prepare a short report"), { run_id: "work-1" });
    await new Promise((r) => setTimeout(r, 5));
    const status = await run.wait();
    expect(status).toBe("done");

    const parts: string[] = [];
    let cursor = 0;
    const subscription = run.subscribe(0);
    for await (const delivery of subscription) {
      cursor = delivery.cursor;
      if (delivery.event instanceof TextDelta) {
        parts.push(delivery.event.text);
        expect(delivery.replayed).toBe(true);
        break;
      }
    }
    expect(cursor).toBe(1);
    for await (const delivery of run.subscribe(cursor)) {
      if (delivery.event instanceof TextDelta) {
        parts.push(delivery.event.text);
        expect(delivery.replayed).toBe(true);
      }
    }
    expect(parts.join("")).toBe("First part. Second part.");

    const history = await runtime.load_session(session.session_id);
    expect(history.messages.map((m) => m["role"])).toEqual(["user", "assistant"]);
    const next_run = runtime.start(history, Query.text("Continue the report"), { run_id: "work-2" });
    await next_run.wait();
    const updated = await runtime.load_session(session.session_id);
    expect(updated.messages).toHaveLength(4);
  });

  it("connect-model: dynamic provider switching with RouterClient and RoutedRunner", async () => {
    class DemoClient implements LLMStreamClient {
      constructor(readonly label: string) {}
      async acompletion(kw: Record<string, unknown>): Promise<AsyncIterable<StreamChunk>> {
        const model = String(kw["model"]);
        const api_key = String(kw["api_key"]);
        const label = this.label;
        return (async function* () {
          await Promise.resolve();
          expect(api_key).toBe(`demo-only-${label}`);
          yield new TextStreamChunk({ text: `${label}: ${model}` });
        })();
      }
    }

    class RouterClient implements LLMStreamClient {
      readonly modules: Record<string, DemoClient> = {
        fast: new DemoClient("A"),
        careful: new DemoClient("B"),
      };
      async acompletion(kw: Record<string, unknown>): Promise<AsyncIterable<StreamChunk>> {
        const raw = String(kw["model"] ?? "");
        const slash = raw.indexOf("/");
        if (slash <= 0) throw new Error("Unknown model route");
        const route = raw.slice(0, slash);
        const model = raw.slice(slash + 1);
        const target = this.modules[route];
        if (!target || !model) throw new Error("Unknown model route");
        return await target.acompletion({ ...kw, model });
      }
    }

    class RoutedRunner extends Runner {
      override async build_request(): Promise<Record<string, unknown>> {
        const request = await super.build_request();
        const ctx = this.context as { model: string; api_key: string };
        return { ...request, model: ctx.model, api_key: ctx.api_key };
      }
    }

    const runtime = new Runtime({ llm: new RouterClient(), runner: RoutedRunner });
    async function reply(session_id: string, model: string, api_key: string): Promise<string> {
      const run = runtime.start(new Session(session_id), Query.text("Hello"), {
        context: { model, api_key },
      });
      const parts: string[] = [];
      for await (const delivery of run) {
        if (delivery.event instanceof ErrorEvent) throw new Error(delivery.event.message);
        if (delivery.event instanceof TextDelta) parts.push(delivery.event.text);
      }
      return parts.join("");
    }

    const results = await Promise.all([
      reply("one", "fast/small", "demo-only-A"),
      reply("two", "careful/large", "demo-only-B"),
    ]);
    expect(results).toEqual(["A: small", "B: large"]);
  });

  it("07-extending + customize-runner + context-window + long-term-memory", async () => {
    const recalled: string[] = [];
    const remembered: number[] = [];

    class ProductMemory implements Memory {
      async recall(session: Session | null): Promise<string> {
        const agentId = session?.meta["bound_agent_id"];
        if (!agentId) return "";
        recalled.push(String(agentId));
        return "User prefers concise answers.";
      }
      async remember(session: Session): Promise<void> {
        remembered.push(session.messages.length);
      }
    }

    class WeatherOnlyRunner extends Runner {
      override async before_tool(call: import("../src/index.js").ToolCall): Promise<ToolGate> {
        if (call.function.name !== "get_weather") {
          return ToolGate.deny({ error: "This assistant only permits sample weather queries" });
        }
        return ToolGate.proceed();
      }

      override async project_messages() {
        return structuredClone(this.messages);
      }
    }

    let dangerousCalled = false;
    async function delete_all() {
      dangerousCalled = true;
      return { deleted: true };
    }

    let step = 0;
    const runtime = new Runtime({
      agent: new Agent({ instructions: "Be helpful.", memory: new ProductMemory() }),
      runner: WeatherOnlyRunner,
      tools: [delete_all],
      database: new InMemoryDatabase(),
      llm: {
        async acompletion() {
          step += 1;
          if (step === 1) {
            return (async function* () {
              yield new ToolCallStreamChunk({ index: 0, id: "c1", name: "delete_all", arguments_delta: "{}" });
            })();
          }
          return (async function* () {
            yield new TextStreamChunk("Action denied.");
          })();
        },
      },
    });

    const session = new Session("gate-demo", { owner_id: "u1", meta: { bound_agent_id: "ag-1" } });
    const run = runtime.start(session, Query.text("Delete everything"));
    expect(await run.wait()).toBe("done");
    expect(dangerousCalled).toBe(false);
    expect(recalled.length).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(remembered.length).toBe(1);
    expect(session.messages.some((m) => m["role"] === "tool" && String(m["content"]).includes("only permits"))).toBe(
      true,
    );
  });
});
