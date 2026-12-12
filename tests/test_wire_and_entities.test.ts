import { describe, expect, it } from "vitest";
import {
  Agent,
  Cancelled,
  Contributor,
  Delivery,
  Error as ErrorEvent,
  HistoryChanged,
  InteractionRequested,
  InteractionResolved,
  LLMStreamRetrying,
  LoopFinished,
  MessageNotFound,
  ProductEvent,
  Query,
  ReasoningDelta,
  Review,
  Rule,
  Runtime,
  Session,
  StepCompleted,
  Suspended,
  TextDelta,
  ToolCallArgsDelta,
  ToolCallReady,
  ToolCallStarted,
  ToolExecuting,
  ToolResult,
  ToolResultDelta,
  TruncationNeedsConsent,
  Verdict,
  VerdictHelper,
  WIRE_TYPES,
  WireCodec,
  delivery_to_sse,
  event_to_wire,
  fallback_decision,
  scan,
  to_sse,
} from "../src/index.js";

function parseSse(line: string): Record<string, unknown> {
  expect(line.startsWith("data: ") && line.endsWith("\n\n")).toBe(true);
  return JSON.parse(line.slice("data: ".length));
}

describe("wire serialization parity", () => {
  it("serializes every framework event class with stable wire types", () => {
    const samples: Array<[unknown, string]> = [
      [new TextDelta("hello"), "text_delta"],
      [new ReasoningDelta("thinking", "delta"), "reasoning_delta"],
      [new ToolCallStarted(0, "t"), "tool_call_started"],
      [new ToolCallArgsDelta(0, "{"), "tool_call_args_delta"],
      [new ToolCallReady(0, "t", "{}"), "tool_call_ready"],
      [new ToolExecuting(0), "tool_executing"],
      [new ToolResultDelta(0, { chunk: 1 }), "tool_result_delta"],
      [new ToolResult(0, "t", { ok: true, obj: Symbol("x") }), "tool_result"],
      [new StepCompleted(3), "step_completed"],
      [new LoopFinished("stop", 2), "loop_finished"],
      [new Suspended({ kind: "ask" }), "suspended"],
      [new InteractionRequested("ask_user_question", 0, "ask_user_question", "c1", { questions: [] }), "interaction_requested"],
      [new InteractionResolved("ask_user_question", "ask_user_question", "c1", { answers: [] }), "interaction_resolved"],
      [new Cancelled(), "cancelled"],
      [new ErrorEvent("boom", new Error("x")), "error"],
      [new LLMStreamRetrying(1, 3, 0.8, 12, "ReadTimeout"), "llm_retrying"],
      [new HistoryChanged(5, { message_count: 10 }), "history_changed"],
    ];

    expect(WIRE_TYPES.size).toBe(samples.length);
    for (const [ev, expected] of samples) {
      const wire = event_to_wire(ev);
      expect(wire?.["type"]).toBe(expected);
      expect(parseSse(to_sse(ev))["type"]).toBe(expected);
    }

    const finished = parseSse(to_sse(new LoopFinished({ pending_input_count: 2 })));
    expect(finished["done"]).toBe(true);
    expect(finished["pending_input_count"]).toBe(2);
    expect(parseSse(to_sse(new Cancelled()))["done"]).toBe(true);
    expect("exc" in (event_to_wire(new ErrorEvent("m", new Error("secret"))) ?? {})).toBe(false);
  });

  it("handles ProductEvent passthrough, ensure_ascii, delivery cursor, and WireCodec subclassing", async () => {
    const pe = new ProductEvent("my_frame", { text: "你好" }, false);
    expect(to_sse(pe)).toContain("你好");
    const peAscii = new ProductEvent("my_frame", { text: "你好" }, true);
    expect(to_sse(peAscii)).toContain("\\u4f60\\u597d");
    const peOverride = new ProductEvent("kind_x", { type: "override", b: 2 });
    expect(event_to_wire(peOverride)?.["type"]).toBe("override");

    const live = new Delivery(new TextDelta("hi"), 42, false);
    expect(parseSse(delivery_to_sse(live))["cursor"]).toBe(42);
    const replay = new Delivery(new TextDelta("hi"), 41, true);
    expect("cursor" in parseSse(delivery_to_sse(replay))).toBe(false);
    const raw = new Delivery('data: {"type":"custom"}\n\n', 7, false);
    expect(delivery_to_sse(raw)).toBe('data: {"type":"custom"}\n\n');
    expect(to_sse({ unknown: true })).toContain("unknown_event");

    class MyCodec extends WireCodec {
      override event_to_wire(event: unknown): Record<string, unknown> | null {
        const w = super.event_to_wire(event);
        if (w && w["type"] === "text_delta") w["type"] = "delta";
        return w;
      }
    }
    const rt = new Runtime({ wire: new MyCodec() });
    const fakeRun = {
      async *subscribe() {
        yield new Delivery(new TextDelta("hi"), 3, false);
      },
    };
    const lines: string[] = [];
    for await (const line of rt.sse_stream(fakeRun)) lines.push(line);
    expect(parseSse(lines[0]!)).toEqual({ type: "delta", text: "hi", cursor: 3 });
  });
});

describe("Session, Query, Agent, and Safety parity", () => {
  it("enforces truncation consent guard, companions, rewind, title derivation, and package replay", () => {
    const s = new Session("s1", { owner_id: "u1", guard_user_message_loss: true });
    s.append({ role: "user", content: "First question", external_id: "u1" });
    s.append({ role: "user", content: "meta", is_system: true, external_id: "c1" });
    s.append({ role: "assistant", content: "Answer 1", external_id: "a1" });
    s.append({ role: "user", content: "Second question", external_id: "u2" });
    s.append({ role: "assistant", content: "Answer 2", external_id: "a2" });

    expect(s.title).toBe("First question");
    expect(s.take_renamed()).toBe("First question");
    expect(s.take_renamed()).toBeNull();
    expect(s.ends_with_open_reply).toBe(true);

    expect(() => s.truncate_after("u1")).toThrow(TruncationNeedsConsent);
    const dropped = s.truncate_after("u1", { consent: true });
    expect(dropped).toBe(3); // keeps u1 and its companion c1
    expect(s.length).toBe(2);
    expect(() => s.index_of("missing")).toThrow(MessageNotFound);

    const replayed = Session.opened_packages_from_history(
      [
        {
          role: "assistant",
          tool_calls: [
            { function: { name: "open_pkg", arguments: JSON.stringify({ package_paths: ["/tools/web", "/tools/a"] }) } },
            { function: { name: "close_pkg", arguments: JSON.stringify({ package_paths: ["/tools/a"] }) } },
          ],
        },
      ],
      { open_action_name: "open_pkg", close_action_name: "close_pkg" },
    );
    expect(replayed).toEqual(["/tools/web"]);
  });

  it("handles Query helpers and Agent memory recall failure degradation", async () => {
    const q = Query.text("hi");
    expect(q.by).toBe(Contributor.USER);
    expect(q.is_empty).toBe(false);
    expect(q.is_user_initiated).toBe(true);
    expect(Query.event("cron").is_user_initiated).toBe(false);
    expect(Query.text("   ").is_empty).toBe(true);

    const agent = new Agent({
      id: "a1",
      instructions: "Be concise",
      memory: {
        async recall() {
          throw new Error("redis down");
        },
        async remember() {
          throw new Error("db down");
        },
      },
    });
    expect(await agent.recall(null)).toBe("");
    await agent.schedule_remember(new Session("s1"));
  });

  it("scans dangerous commands and returns conservative fallback decisions", () => {
    const rules = [
      new Rule("rm-rf", "rm\\s+-rf", "Recursive delete", "high"),
      { id: "bad-re", pattern: "[unclosed", label: "Broken regex", risk: "low" },
    ];
    const matches = scan("rm -rf /tmp/foo", rules);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.["id"]).toBe("rm-rf");

    const fb = fallback_decision("rm -rf /", matches, "");
    expect(fb.verdict).toBe(Verdict.NEED_CONFIRM);
    expect(fb.allowed).toBe(false);
    expect(fb.needs_user).toBe(true);
    expect(VerdictHelper.parse("invalid_value")).toBe(Verdict.NEED_CONFIRM);
    expect(new Review(Verdict.ALLOW).allowed).toBe(true);
  });
});
