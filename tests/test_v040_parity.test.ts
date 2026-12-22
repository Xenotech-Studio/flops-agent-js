import { describe, expect, it } from "vitest";
import {
  InMemoryDatabase,
  Query,
  Runtime,
  Session,
  ToolRegistry,
  register_on_executor_package,
  TextStreamChunk,
} from "../src/index.js";
import {
  CompactionPolicy,
  ProjectionConfig,
  default_summarize,
} from "../src/flops_agent/engine/compaction.js";
import {
  ProjectionFailure,
  frozen_config,
  initial_state,
  parameters,
} from "../src/flops_agent/engine/stable_compaction.js";
import { BASIC_TOOLS, BASIC_PATH } from "../src/flops_agent/tools/on_executor.js";

describe("v0.4.0 parity in flops_agent_js", () => {
  it("supports public patch_session_meta and clear_session_suspended_if under shared session lock", async () => {
    const db = new InMemoryDatabase();
    const runtime = new Runtime({ database: db });
    const derived = runtime.with_overrides({ model: "override-model" });
    const session = await runtime.load_session("s-io", { owner_id: "u1" });
    await runtime.save_session(session);

    await runtime.patch_session_meta(session, { custom: "v1" });
    expect(db.load_meta("s-io", { owner_id: "u1" })?.["custom"]).toBe("v1");

    // Empty patch is a no-op
    await runtime.patch_session_meta(session, {});

    await runtime.mark_session_suspended_async(session, { run_id: "r1", kind: "confirm" });
    const skipped = await derived.clear_session_suspended_if(
      session,
      (stored) => Boolean(stored && (stored as Record<string, unknown>)["run_id"] === "r-other"),
    );
    expect(skipped).toBe(false);
    expect(db.load_meta("s-io", { owner_id: "u1" })?.[session.suspended_field]).toBeTruthy();

    const cleared = await derived.clear_session_suspended_if(
      session,
      (stored) => Boolean(stored && (stored as Record<string, unknown>)["run_id"] === "r1"),
    );
    expect(cleared).toBe(true);
    expect(db.load_meta("s-io", { owner_id: "u1" })?.[session.suspended_field]).toBeUndefined();
    expect(session.meta[session.suspended_field]).toBeUndefined();
  });

  it("merges completion_kwargs properly in with_overrides", () => {
    const base = new Runtime({ completion_kwargs: { temperature: 0.2, top_p: 0.9 } });
    const derived = base.with_overrides({ completion_kwargs: { temperature: 0.8 } });
    expect(derived.completion_kwargs["temperature"]).toBe(0.8);
    expect(derived.completion_kwargs["top_p"]).toBe(0.9);
  });

  it("supports configurable user_soft_trim_exempt_field and predicate with v0.3.0 rollback compat", () => {
    const defaultCfg = new ProjectionConfig();
    const policy = new CompactionPolicy();
    const defaultParams = parameters(defaultCfg, policy);
    // Default user_soft_trim_exempt_field === "isMeta" is omitted for v0.3.0 wire compatibility
    expect(
      Object.prototype.hasOwnProperty.call(
        defaultParams["projection"] as Record<string, unknown>,
        "user_soft_trim_exempt_field",
      ),
    ).toBe(false);
    expect(defaultCfg.user_soft_trim_exempt({ role: "user", isMeta: true })).toBe(true);
    expect(defaultCfg.user_soft_trim_exempt({ role: "user", is_system: true })).toBe(false);

    const customCfg = new ProjectionConfig({ user_soft_trim_exempt_field: "is_system" });
    const customParams = parameters(customCfg, policy);
    expect((customParams["projection"] as Record<string, unknown>)["user_soft_trim_exempt_field"]).toBe(
      "is_system",
    );
    expect(customCfg.user_soft_trim_exempt({ role: "user", is_system: true })).toBe(true);
    expect(customCfg.user_soft_trim_exempt({ role: "user", isMeta: true })).toBe(false);

    const disabledCfg = new ProjectionConfig({ user_soft_trim_exempt_field: "" });
    expect(disabledCfg.user_soft_trim_exempt({ role: "user", isMeta: true })).toBe(false);

    const predCfg = new ProjectionConfig({
      user_soft_trim_exempt_field: "isMeta",
      user_soft_trim_exempt_predicate: (msg) => msg["tag"] === "keep",
    });
    expect(predCfg.user_soft_trim_exempt({ role: "user", isMeta: true })).toBe(false);
    expect(predCfg.user_soft_trim_exempt({ role: "user", tag: "keep" })).toBe(true);

    // frozen_config restores omitted default ("isMeta") even when current runtime uses a different default
    const st = initial_state(defaultCfg, policy, [], null, { format_metadata: () => "" });
    const restored = frozen_config(customCfg, st);
    expect(restored.user_soft_trim_exempt_field).toBe("isMeta");

    // frozen_config rejects unknown serialized projection keys
    const badState = structuredClone(st);
    ((badState["parameters"] as Record<string, unknown>)["projection"] as Record<string, unknown>)["unknown_x"] = 1;
    expect(() => frozen_config(defaultCfg, badState)).toThrow(ProjectionFailure);
  });

  it("supports tool_definitions overrides with validation and deep-copying in register_on_executor_package", () => {
    const reg = new ToolRegistry();
    const customRead = structuredClone(
      BASIC_TOOLS.find((t) => (t["function"] as Record<string, unknown>)["name"] === "local_read_file")!,
    );
    (customRead["function"] as Record<string, unknown>)["description"] = "Custom read tool";

    register_on_executor_package(reg, { tool_definitions: { local_read_file: customRead } });
    // Mutating caller input must not affect registered definition
    (customRead["function"] as Record<string, unknown>)["description"] = "Mutated";
    const stored = reg.tools[BASIC_PATH]!["local_read_file"]!;
    expect((stored["function"] as Record<string, unknown>)["description"]).toBe("Custom read tool");

    expect(() =>
      register_on_executor_package(new ToolRegistry(), {
        tool_definitions: { unknown_tool: { type: "function", function: { name: "unknown_tool" } } },
      }),
    ).toThrow(/Unknown on_executor basic tool override/);

    expect(() =>
      register_on_executor_package(new ToolRegistry(), {
        tool_definitions: { local_read_file: { type: "function", function: { name: "wrong_name" } } },
      }),
    ).toThrow(/does not match function\.name/);
  });

  it("handles empty object Query.is_empty and dollar signs in default_summarize", async () => {
    expect(new Query({ content: {} }).is_empty).toBe(true);
    expect(new Query({ content: { a: 1 } }).is_empty).toBe(false);

    let captured = "";
    const summary = await default_summarize(
      async (req) => {
        captured = String(req.messages[1]?.["content"] ?? "");
        return "ok";
      },
      { model: "test", transcript: "price is $& and $$100", max_output_tokens: 100 },
    );
    expect(summary).toBe("ok");
    expect(captured).toContain("price is $& and $$100");
  });

  it("awaits async Database methods cleanly in load_session/save_session/persist_session_delta", async () => {
    const inner = new InMemoryDatabase();
    const asyncDb = {
      load_meta: async (sid: string, opts?: { owner_id?: string }) => inner.load_meta(sid, opts),
      count_messages: async (sid: string, opts?: { owner_id?: string }) => inner.count_messages(sid, opts),
      load_messages: async (sid: string, opts?: { owner_id?: string }) => inner.load_messages(sid, opts),
      create_session: async (sid: string, opts?: { owner_id?: string; meta?: Record<string, unknown> | null }) =>
        inner.create_session(sid, opts),
      append_messages: async (sid: string, msgs: Record<string, unknown>[], opts?: { owner_id?: string }) =>
        inner.append_messages(sid, msgs, opts),
      truncate_messages: async (sid: string, opts: { keep: number; owner_id?: string }) =>
        inner.truncate_messages(sid, opts),
      replace_message: async (sid: string, idx: number, msg: Record<string, unknown>, opts?: { owner_id?: string }) =>
        inner.replace_message(sid, idx, msg, opts),
      patch_meta: async (sid: string, fields: Record<string, unknown>, opts?: { owner_id?: string }) =>
        inner.patch_meta(sid, fields, opts),
    };
    const llm = {
      async acompletion() {
        async function* gen() {
          yield new TextStreamChunk({ text: "async-db-ok" });
        }
        return gen();
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const runtime = new Runtime({ llm, database: asyncDb as any });
    const session = await runtime.load_session("async-s1");
    const run = runtime.start(session, Query.text("hi"));
    await run.wait();
    const reloaded = await runtime.load_session("async-s1");
    expect(reloaded.messages.length).toBeGreaterThanOrEqual(2);
    expect(reloaded.messages.at(-1)?.["content"]).toBe("async-db-ok");
  });
});
