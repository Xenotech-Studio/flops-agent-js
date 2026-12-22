import { describe, expect, it } from "vitest";
import {
  type Database,
  Error as ErrorEvent,
  InMemoryDatabase,
  Query,
  RunStatus,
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
  choose_recent_boundary,
  digest,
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
    const asyncDb: Database = {
      load_meta: async (sid, opts) => inner.load_meta(sid, opts),
      count_messages: async (sid, opts) => inner.count_messages(sid, opts),
      load_messages: async (sid, opts) => inner.load_messages(sid, opts),
      create_session: async (sid, opts) => inner.create_session(sid, opts),
      append_messages: async (sid, msgs, opts) => inner.append_messages(sid, msgs, opts),
      truncate_messages: async (sid, opts) => inner.truncate_messages(sid, opts),
      replace_message: async (sid, idx, msg, opts) => inner.replace_message(sid, idx, msg, opts),
      patch_meta: async (sid, fields, opts) => inner.patch_meta(sid, fields, opts),
    };
    const llm = {
      async acompletion() {
        async function* gen() {
          yield new TextStreamChunk({ text: "async-db-ok" });
        }
        return gen();
      },
    };
    const runtime = new Runtime({ llm, database: asyncDb });
    const session = await runtime.load_session("async-s1");
    const run = runtime.start(session, Query.text("hi"));
    await run.wait();
    const reloaded = await runtime.load_session("async-s1");
    expect(reloaded.messages.length).toBeGreaterThanOrEqual(2);
    expect(reloaded.messages.at(-1)?.["content"]).toBe("async-db-ok");
  });

  it("serializes concurrent patch_session_meta and clear_session_active_run_async with zero lock overlap or leak", async () => {
    const inner = new InMemoryDatabase();
    let inFlight = 0;
    let overlap = false;
    const enter = async () => {
      inFlight += 1;
      if (inFlight > 1) overlap = true;
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
    };
    const slowDb: Database = {
      load_meta: async (s, o) => {
        await enter();
        return inner.load_meta(s, o);
      },
      load_messages: async (s, o) => inner.load_messages(s, o),
      count_messages: async (s, o) => inner.count_messages(s, o),
      append_messages: async (s, m, o) => inner.append_messages(s, m, o),
      truncate_messages: async (s, o) => inner.truncate_messages(s, o),
      patch_meta: async (s, p, o) => {
        await enter();
        return inner.patch_meta(s, p, o);
      },
      create_session: async (s, o) => inner.create_session(s, o),
    };
    const rt = new Runtime({ database: slowDb });
    const sess = await rt.load_session("race-s1");
    await rt.save_session(sess);
    const p1 = rt.patch_session_meta(sess, { a: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const p2 = rt.clear_session_active_run_async("race-s1", { run_id: "r1" });
    await p1;
    await new Promise((r) => setTimeout(r, 5));
    const p3 = rt.patch_session_meta(sess, { b: 2 });
    await Promise.all([p2, p3]);
    expect(overlap).toBe(false);
    // Lock map must have zero leaked entries after all operations complete
    expect((rt as unknown as { _database_locks: Map<string, unknown> })._database_locks.size).toBe(0);
  });

  it("matches Python v0.4.0 parameters_sha256 byte-for-byte and propagates user_soft_trim_exempt_field in choose_recent_boundary", () => {
    // 1. Default parameters_sha256 must match Python v0.4.0 (float 4.0 / 1.0 serialization)
    const defaultSha = digest(parameters(new ProjectionConfig(), new CompactionPolicy()));
    expect(defaultSha).toBe("e6754c3763c90ee5805ac8b7b1f8b2e1bf0ec1326bb9681260544ac5daa18b11");

    // 2. choose_recent_boundary must preserve custom user_soft_trim_exempt_field="is_system"
    const pc = new ProjectionConfig({
      user_soft_trim_exempt_field: "is_system",
      user_msg_soft_trim_max_chars: 200,
    });
    const pol = new CompactionPolicy({
      verbatim_min_tokens: 100,
      verbatim_max_tokens_abs: 1500,
      verbatim_min_tail_messages: 1,
      verbatim_min_tail_tokens_abs: 10,
      reserved_tail_messages: 1,
      max_output_tokens: 100,
    });
    const msgs = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: i === 2 ? "x".repeat(8000) : "hello world",
      ...(i === 2 ? { is_system: true } : {}),
    }));
    const st = initial_state(pc, pol, [], null, { format_metadata: () => "" });
    const choice = choose_recent_boundary(frozen_config(pc, st), pol, msgs, 0, {
      target_tokens: 1000,
      fixed_overhead_tokens: 0,
      format_metadata: () => "",
    });
    expect(choice.boundary).toBe(3);
    expect(choice.selection).toBe("extended_within_target");
  });

  it("keeps signal non-enumerable in acompletion payload and settles cancellation as STOPPED without Error", async () => {
    let serializedKeys: string[] = [];
    const llm = {
      async acompletion(req: Record<string, unknown>) {
        serializedKeys = Object.keys(JSON.parse(JSON.stringify(req)));
        async function* gen() {
          yield new TextStreamChunk({ text: "part1" });
          await new Promise((r) => setTimeout(r, 200));
          yield new TextStreamChunk({ text: "part2" });
        }
        return gen();
      },
    };
    const rt = new Runtime({ llm, database: new InMemoryDatabase() });
    const sess = await rt.load_session("cancel-s1");
    const run = rt.start(sess, Query.text("hi"));
    const events: unknown[] = [];
    for await (const d of run.subscribe()) {
      events.push(d.event);
      if (d.event instanceof Object && d.event.constructor.name === "TextDelta") {
        await run.stop();
      }
    }
    expect(serializedKeys).not.toContain("signal");
    expect(await run.wait()).toBe(RunStatus.STOPPED);
    expect(events.some((e) => e instanceof ErrorEvent)).toBe(false);
  });
});
