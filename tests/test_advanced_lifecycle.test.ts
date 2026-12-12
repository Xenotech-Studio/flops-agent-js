import { describe, expect, it } from "vitest";
import {
  Cancelled,
  FinishStreamChunk,
  InMemoryDatabase,
  InMemoryRunStore,
  InteractionRequested,
  InteractionResolved,
  LLMStreamRetryPolicy,
  LLMStreamRetrying,
  MemoryInbox,
  Query,
  ReasoningStreamChunk,
  RunStatus,
  Runner,
  Runtime,
  Suspended,
  TextStreamChunk,
  ToolCallStreamChunk,
  ToolRegistry,
  register_ask_user_question,
} from "../src/index.js";

describe("advanced runner lifecycle parity", () => {
  it("settles explicit stop once and exposes authoritative stream_acc / dispatch_committed_count", async () => {
    let cancelCalls = 0;
    let sawStreamAcc = false;

    class InspectRunner extends Runner {
      override async on_cancelled(): Promise<void> {
        cancelCalls += 1;
        sawStreamAcc = this.stream_acc !== null && this.stream_acc.text === "partial";
      }
    }

    let unblock!: () => void;
    const wait = new Promise<void>((r) => {
      unblock = r;
    });
    const rt = new Runtime({
      runner: InspectRunner,
      llm: {
        async acompletion() {
          return (async function* () {
            yield new TextStreamChunk("partial");
            await wait;
            yield new TextStreamChunk("never");
          })();
        },
      },
    });
    const session = (await rt.load_session("s-cancel"))!;
    const run = rt.start(session, Query.text("go"));
    const events: unknown[] = [];
    const subPromise = (async () => {
      for await (const d of run) {
        events.push(d.event);
        if (d.event instanceof Object && d.event.constructor.name === "TextDelta") {
          await rt.stop("s-cancel");
          unblock();
        }
      }
    })();
    await subPromise;
    expect(await run.wait()).toBe(RunStatus.STOPPED);
    expect(cancelCalls).toBe(1);
    expect(sawStreamAcc).toBe(true);
    expect(events.filter((e) => e instanceof Cancelled)).toHaveLength(1);
  });

  it("supports pre-output steer during reasoning without committing discarded reasoning", async () => {
    const inbox = new MemoryInbox();
    const seenPrompts: Array<Array<Record<string, unknown>>> = [];
    let callNum = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const rt = new Runtime({
      inbox,
      database: new InMemoryDatabase(),
      llm: {
        async acompletion(req) {
          seenPrompts.push([...(req["messages"] as Array<Record<string, unknown>>)]);
          callNum += 1;
          if (callNum === 1) {
            return (async function* () {
              yield new ReasoningStreamChunk("thinking about old prompt...");
              // Push steer while still only reasoning
              inbox.push("s-steer", { role: "user", content: "actually do B" }, { deliver: "step" });
              await gate;
              yield new TextStreamChunk("should not commit");
            })();
          }
          return (async function* () {
            yield new TextStreamChunk("Doing B!");
            yield new FinishStreamChunk({ reason: "stop" });
          })();
        },
      },
    });

    const session = (await rt.load_session("s-steer"))!;
    const run = rt.start(session, Query.text("do A"));
    const status = await run.wait();
    releaseFirst();
    expect(status).toBe(RunStatus.DONE);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]!.some((m) => m["content"] === "actually do B")).toBe(true);
    expect(session.last?.["content"]).toBe("Doing B!");
  });

  it("performs silent-reply rescue when reasoning produces no visible text", async () => {
    let calls = 0;
    const rt = new Runtime({
      database: new InMemoryDatabase(),
      llm: {
        async acompletion() {
          calls += 1;
          if (calls === 1) {
            return (async function* () {
              yield new ReasoningStreamChunk("I know the answer is 42.");
              yield new FinishStreamChunk({ reason: "stop" });
            })();
          }
          return (async function* () {
            yield new TextStreamChunk("The answer is 42.");
            yield new FinishStreamChunk({ reason: "stop" });
          })();
        },
      },
    });
    const session = (await rt.load_session("s-rescue"))!;
    const run = rt.start(session, Query.text("what is it?"));
    expect(await run.wait()).toBe(RunStatus.DONE);
    expect(calls).toBe(2);
    expect(session.last?.["content"]).toBe("The answer is 42.");
    expect(String(session.last?.["reasoning_content"])).toContain("I know the answer is 42.");
  });

  it("retries mid-stream transient errors per LLMStreamRetryPolicy", async () => {
    let attempts = 0;
    const rt = new Runtime({
      llm_stream_retry: new LLMStreamRetryPolicy({ max_attempts: 3, backoffs: [0.01] }),
      llm: {
        async acompletion() {
          attempts += 1;
          if (attempts === 1) {
            return (async function* () {
              yield new TextStreamChunk("half");
              const err = new Error("disconnect");
              err.name = "ReadTimeout";
              throw err;
            })();
          }
          return (async function* () {
            yield new TextStreamChunk("complete answer");
          })();
        },
      },
    });
    const session = (await rt.load_session("s-retry"))!;
    const run = rt.start(session, Query.text("hi"));
    const events: unknown[] = [];
    for await (const d of run) events.push(d.event);
    expect(await run.wait()).toBe(RunStatus.DONE);
    expect(attempts).toBe(2);
    expect(events.some((e) => e instanceof LLMStreamRetrying)).toBe(true);
    expect(session.last?.["content"]).toBe("complete answer");
  });

  it("suspends on ask_user_question and resumes cleanly on Query.answer", async () => {
    const db = new InMemoryDatabase();
    const reg = new ToolRegistry();
    register_ask_user_question(reg);
    let step = 0;
    const rt = new Runtime({
      database: db,
      registry: reg,
      llm: {
        async acompletion() {
          step += 1;
          if (step === 1) {
            return (async function* () {
              yield new ToolCallStreamChunk(0, {
                id: "ask-1",
                name: "ask_user_question",
                arguments_delta: JSON.stringify({
                  questions: [{ question: "Color?", options: [{ label: "Red" }, { label: "Blue" }] }],
                }),
              });
            })();
          }
          return (async function* () {
            yield new TextStreamChunk("Great, you chose Blue!");
          })();
        },
      },
    });

    const session = (await rt.load_session("s-ask"))!;
    const run1 = rt.start(session, Query.text("pick a color"));
    const ev1: unknown[] = [];
    for await (const d of run1) ev1.push(d.event);
    expect(await run1.wait()).toBe(RunStatus.SUSPENDED);
    expect(ev1.some((e) => e instanceof InteractionRequested)).toBe(true);
    expect(ev1.some((e) => e instanceof Suspended)).toBe(true);
    expect(session.pending_interaction?.["tool_call_id"]).toBe("ask-1");

    // Reload and resume with Contributor.ANSWER
    const reloaded = (await rt.load_session("s-ask"))!;
    const run2 = rt.start(reloaded, Query.answer({ "Color?": "Blue" }));
    const ev2: unknown[] = [];
    for await (const d of run2) ev2.push(d.event);
    expect(await run2.wait()).toBe(RunStatus.DONE);
    expect(ev2.some((e) => e instanceof InteractionResolved)).toBe(true);
    expect(reloaded.pending_interaction).toBeNull();
    expect(reloaded.last?.["content"]).toBe("Great, you chose Blue!");
  });

  it("resumes pending dispatches after restart without re-calling LLM", async () => {
    const db = new InMemoryDatabase();
    const runStore = new InMemoryRunStore();
    const reg = new ToolRegistry();
    let seenResumeOf: unknown = null;
    reg.register_tool("/tools", "remote_job", { type: "function", function: { name: "remote_job" } });
    reg.register_unified_handler("/tools", "remote_job", async (_args, ctx) => {
      seenResumeOf = ctx.resume_of;
      return { done: true };
    });

    // Simulate state left by a crashed process: assistant tool_call in DB + pending dispatch in RunStore
    db.create_session("s-res");
    db.append_messages("s-res", [
      { role: "user", content: "run job" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tc-99", type: "function", function: { name: "remote_job", arguments: "{}" } }],
      },
    ]);
    runStore.create_run("run-crash", "", "s-res");
    runStore.record_dispatch("run-crash", "tc-99", { remote_task_id: "exec-42" });

    let llmCalls = 0;
    const rt = new Runtime({
      database: db,
      run_store: runStore,
      registry: reg,
      llm: {
        async acompletion() {
          llmCalls += 1;
          return (async function* () {
            yield new TextStreamChunk("Job completed!");
          })();
        },
      },
    });

    const session = (await rt.load_session("s-res"))!;
    const run = rt.start(session, null, { run_id: "run-crash" });
    expect(await run.wait()).toBe(RunStatus.DONE);
    expect(seenResumeOf).toEqual({ remote_task_id: "exec-42" });
    expect(llmCalls).toBe(1); // Only called AFTER resumed tool finished!
    expect(runStore.pending_dispatches("run-crash")).toEqual({});
  });
});
