import { describe, expect, it } from "vitest";
import {
  CompactionPolicy,
  ProjectionConfig,
  abbreviate_repeated_summary_lines,
  adjust_tail_start_for_tool_protocol,
  build_context_projection,
  cjk_char_ratio,
  detect_repeated_lines,
  middle_omit_trim,
  plan_new_compaction,
  quality_gate_check,
  repair_active,
} from "../src/flops_agent/engine/compaction.js";
import * as stable from "../src/flops_agent/engine/stable_compaction.js";
import { CompactionRecord, InMemoryCompactionStore } from "../src/flops_agent/seams/compaction_store.js";

const fmtMeta = (m: Record<string, unknown>) => (m["ts"] ? `ts=${m["ts"]}` : "");

describe("engine.compaction", () => {
  it("estimates CJK vs Latin tokens, trims middle, exempts isMeta user messages, and grades tools", () => {
    const cfg = new ProjectionConfig({
      tool_soft_trim_exempt_names: new Set(["read_exact"]),
      proj_recent_tool_full_count: 1,
      proj_tool_stub_after_count: 2,
      proj_tool_stub_min_chars: 10,
      user_msg_soft_trim_max_chars: 100,
    });

    expect(cfg.estimate_tokens("你好世界")).toBeGreaterThan(cfg.estimate_tokens("abcd"));
    expect(middle_omit_trim("x".repeat(500), 200)).toContain("middle omitted");
    expect(cfg.user_soft_trim_exempt({ role: "user", isMeta: true, content: "x".repeat(500) })).toBe(true);

    const msgs = [
      { role: "user", content: "u0" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "generic", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "old-".repeat(200) },
      { role: "assistant", content: "", tool_calls: [{ id: "t2", function: { name: "read_exact", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t2", content: "exact-".repeat(200) },
      { role: "assistant", content: "", tool_calls: [{ id: "t3", function: { name: "latest", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t3", content: "new-".repeat(200) },
      { role: "user", isMeta: true, content: "M".repeat(300) },
    ];
    const expanded = cfg.expand_canonical_to_llm_messages(msgs, { format_metadata: fmtMeta });
    expect(String(expanded[2]!["content"])).toContain("old tool result elided");
    expect(String(expanded[4]!["content"])).toBe("exact-".repeat(200)); // exempt tool never stubbed/trimmed
    expect(String(expanded[7]!["content"])).toBe("M".repeat(300)); // isMeta exempt

    // Aligns tool tail backward to assistant tool_calls
    expect(adjust_tail_start_for_tool_protocol(msgs, 2)).toBe(1);
  });

  it("enforces summary quality gate, repetition abbreviation, and archive repair", () => {
    expect(cjk_char_ratio("中文测试内容")).toBeGreaterThan(0.9);
    const repLine = "这是一段非常长而且不断重复出现的异常摘要句子内容测试用来触发检测。";
    const repeated = `${repLine}\n${repLine}\n${repLine}\n正常行`;
    expect(detect_repeated_lines(repeated)).toBe(repLine);
    expect(abbreviate_repeated_summary_lines(repeated)).toContain("（repeat：“");

    expect(quality_gate_check("short", "transcript")).toContain("too_short");
    const cjkTranscript = "这是一段很长的中文对话内容。".repeat(50);
    const enSummary = "This is an English summary that silently switched languages. ".repeat(30);
    expect(quality_gate_check(enSummary, cjkTranscript)).toContain("language_shift");

    const store = new InMemoryCompactionStore();
    const rec = new CompactionRecord("c1", 2, "S".repeat(100));
    store.append_and_activate("s1", rec);
    const policy = new CompactionPolicy({ enabled: true });
    const cfg = new ProjectionConfig();
    const msgs = [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
    ];
    expect(repair_active(policy, cfg, msgs, rec, store.list_compactions("s1"), fmtMeta).changed).toBe(false);
    const bad = new CompactionRecord("c2", 99, "S".repeat(100));
    const repaired = repair_active(policy, cfg, msgs, bad, store.list_compactions("s1"), fmtMeta);
    expect(repaired.changed).toBe(true);
    expect(repaired.new_active_id).toBe("c1");

    const proj = build_context_projection(cfg, msgs, rec, { format_metadata: fmtMeta });
    expect(proj.messages[0]!["role"]).toBe("system");
    expect(plan_new_compaction(policy, cfg, msgs, null, fmtMeta, { force: false })).toBeNull();
  });
});

describe("engine.stable_compaction", () => {
  it("tracks generation digests, identity adoption (v3), reanchoring, and overflow folding", () => {
    const cfg = new ProjectionConfig();
    const policy = new CompactionPolicy({ enabled: true, reserved_tail_messages: 2, max_output_tokens: 200 });
    const msgs = [
      { role: "user", content: "msg 0", _id: "id-0" },
      { role: "assistant", content: "msg 1", _id: "id-1" },
      { role: "user", content: "msg 2", _id: "id-2" },
      { role: "assistant", content: "msg 3", _id: "id-3" },
    ];

    const state = stable.initial_state(cfg, policy, msgs, null, { format_metadata: fmtMeta });
    expect(stable.check_history(state, msgs).status).toBe("match");

    const proj = stable.project(cfg, msgs, null, state, { format_metadata: fmtMeta });
    expect(proj.messages).toHaveLength(4);

    // Adopt identity chain v3
    const v3 = stable.adopt_identity(state, msgs, "_id");
    expect(v3["history_digest_version"]).toBe(stable.IDENTITY_DIGEST_VERSION);
    expect(stable.check_history(v3, msgs).status).toBe("match");

    // Mutate tail and reanchor
    const mutated = [...msgs.slice(0, 3), { role: "assistant", content: "rewritten", _id: "id-3-new" }];
    expect(stable.check_history(v3, mutated).status).toBe("tail_rewritten");
    const reanchored = stable.reanchor_state(v3, mutated);
    expect(reanchored["generation"]).toBe(1);
    expect(stable.check_history(reanchored, mutated).status).toBe("match");

    // Overflow splitting
    const telemetry = new stable.SummaryFoldTelemetry();
    const folded = stable.fold_summary_on_context_overflow(
      "",
      msgs,
      (prev, seg) => {
        if (seg.length > 2) {
          throw new Error("context_length_exceeded");
        }
        return `${prev}[${seg.map((m) => m["content"]).join(",")}]`;
      },
      (err) => err instanceof Error && err.message.includes("context_length_exceeded"),
      { telemetry },
    );
    expect(telemetry.initial_overflow).toBe(true);
    expect(telemetry.split_events).toBe(1);
    expect(folded).toBe("[msg 0,msg 1][msg 2,msg 3]");
  });
});
