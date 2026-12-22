import { describe, expect, it } from "vitest";
import * as fa from "../src/index.js";
import { StreamAccumulator } from "../src/flops_agent/engine/stream.js";
import { tool_call_from_dict, tool_call_to_openai } from "../src/flops_agent/tools/schema.js";

describe("kernel contract parity", () => {
  it("has no duplicate names in __all__", () => {
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const name of fa.__all__) {
      if (seen.has(name)) dupes.push(name);
      seen.add(name);
    }
    expect(dupes).toEqual([]);
  });

  it("exports version 0.3.0 and at least 55 public names", () => {
    expect(fa.__version__).toBe("0.3.0");
    expect(fa.__all__.length).toBeGreaterThanOrEqual(55);
  });

  it("exports every runtime value declared in __all__ (excluding TypeScript type-only protocols)", () => {
    const typeOnlyNames = new Set([
      "Memory",
      "Coalescer",
      "Database",
      "RunStore",
      "Inbox",
      "Inspector",
      "OpenAIToolCall",
      "ToolArguments",
      "DispatchRecord",
      "StreamChunk",
      "AgentEvent",
      "LLMStreamClient",
      "SessionStore",
      "ToolExecutor",
      "DispatchLedger",
      "RealtimeInputEvent",
      "RealtimeOutputEvent",
      "RealtimeWebSocket",
      "RealtimeTransportFactory",
      "RealtimeHistoryItem",
    ]);
    const missing: string[] = [];
    for (const name of fa.__all__) {
      if (typeOnlyNames.has(name)) continue;
      if (!(name in fa)) missing.push(name);
    }
    expect(missing).toEqual([]);
  });

  it("supports typed public contracts end-to-end", () => {
    const call = new fa.ToolCall({
      id: "call-1",
      function: new fa.ToolFunction("weather", '{"city":"Paris"}'),
    });
    const roundtripped = tool_call_from_dict(tool_call_to_openai(call) as unknown as Record<string, unknown>);
    expect(roundtripped.id).toBe(call.id);
    expect(roundtripped.function.name).toBe("weather");
    expect(roundtripped.function.arguments).toBe('{"city":"Paris"}');

    expect(new fa.InMemoryRunStore().get_meta("missing")).toBeNull();

    const acc = new StreamAccumulator();
    expect(Array.from(acc.feed(new fa.TextStreamChunk("hi"))).map((e) => e.constructor.name)).toEqual(["TextDelta"]);
    expect(
      Array.from(
        acc.feed(new fa.ToolCallStreamChunk(0, { id: "call-1", name: "weather", arguments_delta: "{}" })),
      ).map((e) => e.constructor.name),
    ).toEqual(["ToolCallStarted", "ToolCallArgsDelta"]);

    const finish = new fa.FinishStreamChunk({ reason: "stop", usage: { total_tokens: 9 } });
    expect(finish.kind).toBe("finish");
    expect(finish.usage).toEqual({ total_tokens: 9 });

    expect(typeof fa.StepPlan.call_llm).toBe("function");
    expect(typeof fa.StepPlan.dispatch).toBe("function");
    expect(typeof fa.StepPlan.finish).toBe("function");
  });

  it("rejects non-StreamChunk inputs in StreamAccumulator.feed at runtime", () => {
    const acc = new StreamAccumulator();
    expect(() => Array.from(acc.feed({ choices: [] } as unknown as fa.StreamChunk))).toThrow(TypeError);
  });
});
