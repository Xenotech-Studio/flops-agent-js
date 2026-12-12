import { describe, expect, it } from "vitest";
import {
  ExecutorLink,
  InMemoryDispatchLedger,
  ROUTE_EXECUTOR,
  ToolCall,
  ToolContext,
  ToolFunction,
  ToolOutcome,
  ToolRegistry,
  executor,
  register_ask_user_question,
  register_on_executor_package,
  tools,
} from "../src/index.js";

describe("tools schema, registry, and dispatch", () => {
  it("parses, classifies, and repairs malformed tool arguments", () => {
    expect(tools.parse_tool_arguments('{"a": 1}').arguments).toEqual({ a: 1 });
    expect(tools.parse_tool_arguments("").arguments).toEqual({});
    expect(tools.parse_tool_arguments(null).arguments).toEqual({});

    const notObj = tools.parse_tool_arguments("[1, 2]");
    expect(notObj.ok).toBe(false);
    expect(notObj.fail_kind).toBe(tools.FAIL_NOT_OBJECT);

    const truncated = tools.parse_tool_arguments('{"a": "unterminated');
    expect(truncated.ok).toBe(false);
    expect(truncated.fail_kind).toBe(tools.FAIL_TRUNCATED);

    const invalid = tools.parse_tool_arguments('{"a" 1}');
    expect(invalid.ok).toBe(false);
    expect(invalid.fail_kind).toBe(tools.FAIL_INVALID_JSON);

    const repaired = tools.parse_tool_arguments('{"a": ["x"], "search_goal": 查找最新新闻, "mode": "y"}');
    expect(repaired.ok).toBe(true);
    expect(repaired.repaired).toBe(true);
    expect(repaired.arguments["search_goal"]).toBe("查找最新新闻");
  });

  it("enforces package gating, capability visibility, and executor routing", async () => {
    const reg = new ToolRegistry();
    reg.register_package("/tools/web", { name: "Web", description: "Search", system_prompt: "Cite sources." });
    reg.register_tool(
      "/tools/web",
      "web_search",
      { type: "function", function: { name: "web_search", description: "search" } },
      ({ query }: { query: string }) => ({ hits: [query] }),
      { hidden_when: ["offline"] },
    );
    register_on_executor_package(reg);
    register_ask_user_question(reg);

    // Without executor:online capability, executor tools are hidden
    expect(reg.visible_tools(["/tools", "/tools/web", "/tools/on_executor/basic"], new Set()).map((t) => (t["function"] as { name: string }).name)).toEqual([
      "ask_user_question",
      "web_search",
    ]);
    // With offline capability, web_search is hidden
    expect(reg.visible_tools(["/tools/web"], new Set(["offline"]))).toEqual([]);
    // With executor:online + executor.files.read, only local_read_file is visible from basic
    expect(
      reg
        .visible_tools(["/tools/on_executor/basic"], new Set(["executor:online", "executor.files.read"]))
        .map((t) => (t["function"] as { name: string }).name),
    ).toEqual(["local_read_file"]);

    // Package gate refuses unopened package with open_package_request
    const unopenedCtx = new ToolContext({
      user_id: "u1",
      session_id: "s1",
      function_name: "web_search",
      tool_domains: ["/tools"],
      registry: reg,
    });
    const gated = (await tools.dispatch_tool(
      new ToolCall({ id: "c1", function: new ToolFunction("web_search", '{"query":"hi"}') }),
      { query: "hi" },
      unopenedCtx,
    )) as Record<string, unknown>;
    expect(gated["success"]).toBe(false);
    expect(gated["required_package_path"]).toBe("/tools/web");

    // Opened package dispatches cleanly
    const openedCtx = new ToolContext({
      user_id: "u1",
      session_id: "s1",
      function_name: "web_search",
      tool_domains: ["/tools", "/tools/web"],
      registry: reg,
    });
    const okRes = await tools.dispatch_tool(
      new ToolCall({ id: "c2", function: new ToolFunction("web_search", '{"query":"hi"}') }),
      { query: "hi" },
      openedCtx,
    );
    expect(okRes).toEqual({ hits: ["hi"] });

    // Executor-routed tool without router fails cleanly (never falls back)
    expect(reg.route_of("local_read_file")).toBe(ROUTE_EXECUTOR);
    const execCtx = new ToolContext({
      user_id: "u1",
      session_id: "s1",
      function_name: "local_read_file",
      tool_domains: ["/tools", "/tools/on_executor/basic"],
      registry: reg,
    });
    const noRouter = (await tools.dispatch_tool(
      new ToolCall({ id: "c3", function: new ToolFunction("local_read_file", "{}") }),
      {},
      execCtx,
    )) as Record<string, unknown>;
    expect(noRouter["success"]).toBe(false);
    expect(String(noRouter["error"])).toContain("ToolRouter");

    // With router, delegates to dispatch_to_executor
    const viaRouter = await tools.dispatch_tool(
      new ToolCall({ id: "c4", function: new ToolFunction("local_read_file", "{}") }),
      {},
      execCtx,
      {
        router: {
          async dispatch_to_executor() {
            return new ToolOutcome({ content: "from-device" }, true);
          },
        },
      },
    );
    expect(viaRouter).toBeInstanceOf(ToolOutcome);
  });
});

describe("executor link & protocol", () => {
  it("streams chunks, deduplicates terminal outcomes, parks and resumes without resending", async () => {
    const P = executor.protocol;
    const ledger = new InMemoryDispatchLedger();
    const link = new ExecutorLink({ ledger });
    const deltas: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];

    const p = link.dispatch({
      task_id: "t1",
      message: P.run_tool("t1", "local_exec_command", { command: "echo hi" }),
      send: async (msg) => {
        sent.push(msg);
        link.receive(P.stream_chunk("t1", "hi\n"));
        link.receive(P.stream_meta("t1", { exit_code: 0 }));
        const ack1 = link.receive(P.result("t1", { stdout: "hi\n" }));
        const ack2 = link.receive(P.result("t1", { stdout: "duplicate" }));
        expect(ack1).toEqual(P.result_ack("t1"));
        expect(ack2).toEqual(P.result_ack("t1"));
      },
      stream_sink: (d) => deltas.push(d),
      timeout: 5,
    });

    const res = await p;
    expect(res).toEqual({ stdout: "hi\n" });
    expect(deltas).toEqual([{ stdout_append: "hi\n" }, { set: { exit_code: 0 } }]);
    expect(sent).toHaveLength(1);

    // Park before waiter exists, then resume without resending
    const ack = link.receive(P.result("t2", { parked: true }));
    expect(ack).toEqual(P.result_ack("t2"));
    const resumed = await link.dispatch({
      task_id: "t2",
      message: P.run_tool("t2", "local_read_file", {}),
      send: null,
      timeout: 5,
      resume: true,
    });
    expect(resumed).toEqual({ parked: true });
  });
});
