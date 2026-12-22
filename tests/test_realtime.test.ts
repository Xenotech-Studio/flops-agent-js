import { describe, expect, it } from "vitest";
import {
  AssistantTranscriptDelta,
  AudioFormat,
  DuplicateToolResultError,
  HistorySeedApplied,
  InterruptionPolicy,
  OpenAIRealtimeClient,
  QwenOmniRealtimeClient,
  RealtimeError,
  RealtimeErrorEvent,
  RealtimeErrorPolicy,
  RealtimeSessionBridge,
  RealtimeSessionConfig,
  RealtimeSessionEnded,
  RealtimeSessionStarted,
  RealtimeSessionStateError,
  RealtimeToolCallRequested,
  RealtimeToolDefinition,
  RealtimeToolResultRecorded,
  RealtimeUnsupportedOperationError,
  ResponseDone,
  ResponseInterrupted,
  ResponseStarted,
  SessionWriteBackEvent,
  ToolResultDeliveryAmbiguousError,
  TurnDetectionConfig,
  UnknownToolCallError,
  UserTranscriptDone,
  build_realtime_history_seed,
  realtime,
  tool_definitions_from_schemas,
} from "../src/index.js";
import type { RealtimeTransportFactory, RealtimeWebSocket } from "../src/index.js";
import {
  encode_openai_session_update,
  encode_qwen_session_update,
  openai_realtime_capabilities,
} from "../src/flops_agent/providers/index.js";
import { OpenAIDialectDecoder as WireDecoder } from "../src/flops_agent/providers/_realtime_wire.js";

class MockRealtimeWebSocket implements RealtimeWebSocket {
  sent: Record<string, unknown>[] = [];
  private _incoming: Array<string | null> = [];
  private _waiters: Array<(val: string | null) => void> = [];
  closed = false;
  close_code: number | null = null;
  close_reason = "";
  failNextSend: Error | null = null;

  pushServer(obj: Record<string, unknown>): void {
    const raw = JSON.stringify(obj);
    if (this._waiters.length > 0) {
      const resolve = this._waiters.shift()!;
      resolve(raw);
    } else {
      this._incoming.push(raw);
    }
  }

  pushEof(code = 1000, reason = "normal"): void {
    this.close_code = code;
    this.close_reason = reason;
    if (this._waiters.length > 0) {
      const resolve = this._waiters.shift()!;
      resolve(null);
    } else {
      this._incoming.push(null);
    }
  }

  async send_text(data: string): Promise<void> {
    if (this.failNextSend) {
      const err = this.failNextSend;
      this.failNextSend = null;
      throw err;
    }
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  async recv_text(): Promise<string | null> {
    if (this._incoming.length > 0) {
      return this._incoming.shift()!;
    }
    return await new Promise<string | null>((resolve) => {
      this._waiters.push(resolve);
    });
  }

  async close(code = 1000, reason = ""): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.close_code = code;
      this.close_reason = reason;
      while (this._waiters.length > 0) {
        this._waiters.shift()!(null);
      }
      this._incoming.push(null);
    }
  }
}

class MockTransport implements RealtimeTransportFactory {
  ws: MockRealtimeWebSocket;
  lastUrl = "";
  lastHeaders: Record<string, string> = {};

  constructor(ws?: MockRealtimeWebSocket) {
    this.ws = ws ?? new MockRealtimeWebSocket();
  }

  async connect(
    url: string,
    opts: { headers: Readonly<Record<string, string>>; timeout: number },
  ): Promise<RealtimeWebSocket> {
    this.lastUrl = url;
    this.lastHeaders = { ...opts.headers };
    return this.ws;
  }
}

describe("Realtime subsystem (v0.4.0 1:1 parity)", () => {
  it("exports complete realtime namespace and tool definitions helper", () => {
    expect(typeof realtime.RealtimeSessionBridge).toBe("function");
    expect(typeof realtime.build_realtime_history_seed).toBe("function");
    const defs = tool_definitions_from_schemas([
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Look up weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ]);
    expect(defs).toHaveLength(1);
    expect(defs[0]!.to_realtime_schema()).toEqual({
      type: "function",
      name: "get_weather",
      description: "Look up weather",
      parameters: { type: "object", properties: { city: { type: "string" } } },
    });
    expect(defs[0]!.to_nested_schema()).toEqual({
      type: "function",
      function: {
        name: "get_weather",
        description: "Look up weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    });
  });

  it("build_realtime_history_seed handles orphan tools, dangling tool calls, and multimodal warnings", () => {
    const history = [
      { role: "user", content: "Check weather" },
      { role: "tool", tool_call_id: "orphan_1", content: "stray" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tc_ok", type: "function", function: { name: "weather", arguments: '{"city":"NYC"}' } }],
      },
      { role: "tool", tool_call_id: "tc_ok", content: "sunny" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tc_dangling", type: "function", function: { name: "pending_fn", arguments: "{}" } }],
      },
    ];
    const seedDrop = build_realtime_history_seed(history, { dangling_tool_call_policy: "drop" });
    expect(Array.from(seedDrop.seeded_call_ids)).toEqual(["tc_ok"]);
    expect(seedDrop.warnings.some((w) => w.code === "orphaned_tool_result_dropped")).toBe(true);
    expect(seedDrop.warnings.some((w) => w.code === "unanswered_tool_call_detected")).toBe(true);

    const seedSynth = build_realtime_history_seed(history, { dangling_tool_call_policy: "synthesize_abort" });
    expect(Array.from(seedSynth.seeded_call_ids)).toEqual(["tc_ok", "tc_dangling"]);
    expect(seedSynth.warnings.some((w) => w.code === "unanswered_tool_call_detected")).toBe(true);
  });

  it("encodes OpenAI GA and Beta session updates accurately", () => {
    const cfg = new RealtimeSessionConfig({
      instructions: "Be brief",
      voice: "marin",
      output_modalities: ["text", "audio"],
      tools: [new RealtimeToolDefinition({ name: "lookup", description: "Look up" })],
      temperature: 0.7,
    });
    const ga = encode_openai_session_update(cfg, { api_mode: "ga" });
    const gaSess = ga["session"] as Record<string, unknown>;
    expect(gaSess["type"]).toBe("realtime");
    expect(gaSess["output_modalities"]).toEqual(["audio"]);
    expect("temperature" in gaSess).toBe(false);
    expect((gaSess["audio"] as Record<string, Record<string, unknown>>)["output"]!["voice"]).toBe("marin");

    const beta = encode_openai_session_update(cfg, { api_mode: "beta" });
    const betaSess = beta["session"] as Record<string, unknown>;
    expect(betaSess["modalities"]).toEqual(["text", "audio"]);
    expect(betaSess["temperature"]).toBe(0.7);
    expect(betaSess["input_audio_format"]).toBe("pcm16");
  });

  it("encodes Qwen-Omni flat & nested updates and enforces JPEG + audio-before-image guards", async () => {
    const cfg = new RealtimeSessionConfig({
      voice: "Cherry",
      output_modalities: ["audio"],
      tools: [new RealtimeToolDefinition({ name: "ping", description: "Ping" })],
    });
    const flat = encode_qwen_session_update(cfg, { session_schema: "flat", tool_schema: "nested" });
    const flatSess = flat["session"] as Record<string, unknown>;
    expect(flatSess["modalities"]).toEqual(["text", "audio"]);
    expect(flatSess["output_audio_format"]).toBe("pcm24");
    expect((flatSess["tools"] as Array<Record<string, unknown>>)[0]!["function"]).toBeDefined();

    const nested = encode_qwen_session_update(cfg, { session_schema: "nested", tool_schema: "flat" });
    const nestedSess = nested["session"] as Record<string, unknown>;
    expect((nestedSess["audio"] as Record<string, unknown>)["output"]).toBeDefined();

    const transport = new MockTransport();
    const client = new QwenOmniRealtimeClient({
      api_key: "test-key",
      transport,
    });
    const session = await client.connect(cfg);
    // Reject non-JPEG
    await expect(session.append_image(new Uint8Array([1, 2, 3]), { mime_type: "image/png" })).rejects.toBeInstanceOf(
      RealtimeUnsupportedOperationError,
    );
    // Reject JPEG before audio
    await expect(session.append_image(new Uint8Array([1, 2, 3]), { mime_type: "image/jpeg" })).rejects.toBeInstanceOf(
      RealtimeSessionStateError,
    );
    // After audio, JPEG succeeds
    await session.append_audio(new Uint8Array([0, 0, 1, 1]));
    await session.append_image(new Uint8Array([0xff, 0xd8, 0xff]), { mime_type: "image/jpeg" });
    expect(transport.ws.sent.some((f) => f["type"] === "input_image_buffer.append")).toBe(true);
    await session.close();
  });

  it("OpenAIDialectDecoder suppresses historical seeded call_ids and incomplete function_calls", () => {
    const decoder = new WireDecoder({
      provider: "openai",
      model: "gpt-realtime",
      capabilities: openai_realtime_capabilities("ga"),
      error_policy: new RealtimeErrorPolicy(),
      output_audio_format: new AudioFormat("pcm16", 24000, 1),
    });
    const seeded = new Set(["hist_call_1"]);
    expect(
      decoder.decode_object(
        {
          type: "response.function_call_arguments.done",
          call_id: "hist_call_1",
          name: "old_tool",
          arguments: "{}",
        },
        { seeded_call_ids: seeded },
      ),
    ).toEqual([]);
    // Incomplete status on output_item.done must NOT emit RealtimeToolCallRequested
    const inc = decoder.decode_object(
      {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "live_inc",
          name: "tool_a",
          arguments: "{",
          status: "incomplete",
        },
      },
      { seeded_call_ids: seeded },
    );
    expect(inc.some((e) => e instanceof RealtimeToolCallRequested)).toBe(false);
    // Missing name on arguments.done waits for output_item.done
    const held = decoder.decode_object(
      {
        type: "response.function_call_arguments.done",
        call_id: "beta_call",
        arguments: '{"x":1}',
      },
      { seeded_call_ids: seeded },
    );
    expect(held.some((e) => e instanceof RealtimeToolCallRequested)).toBe(false);
    const done = decoder.decode_object(
      {
        type: "response.output_item.done",
        response_id: "r1",
        item: {
          type: "function_call",
          id: "item_1",
          call_id: "beta_call",
          name: "my_fn",
          status: "completed",
        },
      },
      { seeded_call_ids: seeded },
    );
    expect(done).toHaveLength(1);
    const req = done[0] as RealtimeToolCallRequested;
    expect(req).toBeInstanceOf(RealtimeToolCallRequested);
    expect(req.name).toBe("my_fn");
    expect(req.arguments).toBe('{"x":1}');
  });

  it("RealtimeSessionBridge handles ASR anchor_and_replace, atomic tool_exchange, delivery_uncertain, barge-in, and lossless end_call", async () => {
    const ws = new MockRealtimeWebSocket();
    const transport = new MockTransport(ws);
    const client = new OpenAIRealtimeClient({
      model: "gpt-realtime",
      api_key: "sk-test",
      transport,
    });
    const bridge = new RealtimeSessionBridge({
      client,
      session_id: "sess_1",
      config: new RealtimeSessionConfig({
        turn_detection: new TurnDetectionConfig({ mode: "server_vad" }),
      }),
      interruption_policy: new InterruptionPolicy({ write_back_mode: "anchor_and_replace" }),
    });

    const report = await bridge.start({
      history_messages: [
        { role: "user", content: "Prior message" },
        { role: "assistant", content: "Prior reply" },
      ],
    });
    expect(report.mode).toBe("conversation_items");
    expect(transport.lastHeaders["Authorization"]).toBe("Bearer sk-test");

    // Push server lifecycle: session.created -> audio committed -> late ASR -> response with tool call -> interrupt
    ws.pushServer({ type: "session.created", session: { id: "s1", model: "gpt-realtime" } });
    ws.pushServer({ type: "input_audio_buffer.committed", item_id: "u1" });
    ws.pushServer({ type: "response.created", response: { id: "r1" } });
    ws.pushServer({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "c1", name: "lookup" },
    });
    ws.pushServer({
      type: "response.function_call_arguments.done",
      response_id: "r1",
      item_id: "i1",
      call_id: "c1",
      name: "lookup",
      arguments: '{"q":"docs"}',
    });
    ws.pushServer({ type: "response.done", response: { id: "r1", status: "completed" } });
    ws.pushServer({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u1",
      transcript: "Look up docs",
    });

    const writeBacks: SessionWriteBackEvent[] = [];
    let toolReq: RealtimeToolCallRequested | null = null;
    for await (const ev of bridge.events()) {
      if (ev instanceof SessionWriteBackEvent) {
        writeBacks.push(ev);
        if (ev.record_kind === "user_transcript") {
          break;
        }
      }
      if (ev instanceof RealtimeToolCallRequested) {
        toolReq = ev;
      }
    }

    expect(toolReq).not.toBeNull();
    // Anchor + replace for out-of-order ASR
    const anchor = writeBacks.find((w) => w.record_kind === "user_audio_placeholder");
    const replaced = writeBacks.find((w) => w.record_kind === "user_transcript");
    expect(anchor).toBeDefined();
    expect(replaced?.operation).toBe("replace");
    expect(replaced?.replaces_item_id).toBe("u1");
    expect(replaced?.causal_index).toBe(anchor?.causal_index);

    // Unknown tool call raises UnknownToolCallError
    await expect(bridge.submit_tool_result("nope", "x")).rejects.toBeInstanceOf(UnknownToolCallError);

    // Simulate mid-flight wire failure -> delivery_uncertain -> blind retry rejected
    ws.failNextSend = new Error("tcp reset");
    await expect(bridge.submit_tool_result("c1", { ok: true })).rejects.toThrow("tcp reset");
    expect(bridge.pending_tool_calls["c1"]?.delivery_uncertain).toBe(true);
    await expect(bridge.submit_tool_result("c1", { ok: true })).rejects.toBeInstanceOf(
      ToolResultDeliveryAmbiguousError,
    );

    // Explicit opt-in retry succeeds and records atomic tool_exchange
    const rec = await bridge.submit_tool_result("c1", { found: 3 }, { allow_retry_after_uncertain_delivery: true });
    expect(rec).toBeInstanceOf(RealtimeToolResultRecorded);
    await expect(bridge.submit_tool_result("c1", { found: 3 })).rejects.toBeInstanceOf(DuplicateToolResultError);

    // Lossless end_call returns queued atomic tool_exchange write-back in final_write_backs
    const summary = await bridge.end_call();
    expect(summary.tool_calls_completed).toBe(1);
    const tx = summary.final_write_backs.find((w) => w.record_kind === "tool_exchange");
    expect(tx).toBeDefined();
    expect(tx!.messages).toHaveLength(2);
    expect(tx!.messages[0]!["role"]).toBe("assistant");
    expect(tx!.messages[1]!["role"]).toBe("tool");
  });

  it("RealtimeSessionBridge barge-in locks client_aligned transcript against late server done", async () => {
    const ws = new MockRealtimeWebSocket();
    const client = new OpenAIRealtimeClient({ transport: new MockTransport(ws) });
    const bridge = new RealtimeSessionBridge({ client, session_id: "sess_barge" });
    await bridge.start();

    ws.pushServer({ type: "response.created", response: { id: "r_barge" } });
    ws.pushServer({
      type: "response.output_audio_transcript.delta",
      response_id: "r_barge",
      item_id: "a1",
      delta: "Hello world, this is a long sentence...",
    });

    let interrupted: ResponseInterrupted | null = null;
    for await (const ev of bridge.events()) {
      if (ev instanceof AssistantTranscriptDelta) {
        interrupted = await bridge.interrupt({
          audio_end_ms: 420,
          heard_transcript: "Hello world",
        });
        ws.pushServer({
          type: "response.output_audio_transcript.done",
          response_id: "r_barge",
          item_id: "a1",
          transcript: "Hello world, this is a long sentence that was never heard.",
        });
        ws.pushServer({ type: "response.done", response: { id: "r_barge", status: "cancelled" } });
        ws.pushEof();
      }
      if (ev instanceof RealtimeSessionEnded) {
        break;
      }
    }
    expect(interrupted?.truncated_at_ms).toBe(420);
    expect(ws.sent.some((f) => f["type"] === "conversation.item.truncate" && f["audio_end_ms"] === 420)).toBe(true);
    const summary = await bridge.end_call();
    expect(summary.interruptions).toBe(1);
  });
});
