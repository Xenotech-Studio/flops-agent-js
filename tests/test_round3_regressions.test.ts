/**
 * Round-3 independent acceptance review regression suite for `flops_agent_js`.
 *
 * Covers every JS blocker & major counterexample on default Node 20.19.0
 * (WITHOUT `--experimental-websocket` or external `ws` dependency):
 * - B-1: Pure Node RFC 6455 WebSocketsTransportFactory on Node 20, custom headers,
 *        abnormal close 4001 -> RealtimeErrorEvent before RealtimeSessionEnded,
 *        max_size (1009), send_text on closed socket, idempotent recv_text() EOF.
 * - B-2: bridge.events() early break exits cleanly with ZERO deadlock;
 *        _WakeSignal zero resolver leak across 100 rapid frames.
 * - M-1: _PARAMETERS_BRAND JSON roundtrip SHA-256 identity, Python float formatting
 *        (1e-5 / -0.0 / 1e16), plan() prepares each message at most once (N, not 2N).
 * - M-2: parse_callable_signature bare single-param arrow, echoInput(input) receives
 *        string, has_object_rest receives stream_sink, record_dispatch catches rejection.
 * - M-3: OpenAI Beta empty-string name fallback, top-level exports.
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import type * as net from "node:net";
import { describe, expect, it } from "vitest";

import * as sdk from "../src/flops_agent/index.js";
import {
  OpenAIRealtimeClient,
  RealtimeErrorEvent,
  RealtimeSessionBridge,
  RealtimeSessionClosedError,
  RealtimeSessionConfig,
  RealtimeSessionEnded,
  RealtimeToolCallRequested,
  SessionWriteBackEvent,
  WebSocketsTransportFactory,
  format_history_as_instructions,
} from "../src/flops_agent/index.js";
import { CompactionPolicy, ProjectionConfig } from "../src/flops_agent/engine/compaction.js";
import * as stable_compaction from "../src/flops_agent/engine/stable_compaction.js";
import { ToolContext, kwargs_adapter } from "../src/flops_agent/tools/registry.js";
import { parse_callable_signature } from "../src/flops_agent/tools/schema.js";

// ── Minimal RFC 6455 localhost WebSocket test server (zero external deps) ────

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWsText(sock: net.Socket, obj: unknown): void {
  const buf = Buffer.from(typeof obj === "string" ? obj : JSON.stringify(obj), "utf8");
  sock.write(encodeServerFrame(0x1, buf));
}

function sendWsClose(sock: net.Socket, code: number, reason: string): void {
  const r = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + r.length);
  payload.writeUInt16BE(code, 0);
  r.copy(payload, 2);
  sock.write(encodeServerFrame(0x8, payload));
}

function parseClientFrames(
  sock: net.Socket,
  onText: (text: string) => void,
  onClose?: (code: number) => void,
): void {
  let buf = Buffer.alloc(0);
  sock.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(need);
      if (opcode === 0x1) onText(payload.toString("utf8"));
      else if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        onClose?.(code);
        sock.end();
      }
    }
  });
}

async function startMockWsServer(
  handler: (sock: net.Socket, req: http.IncomingMessage) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer();
  server.on("upgrade", (req, sock: net.Socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    sock.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    handler(sock, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    url: `ws://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Round-3 JS blockers and majors", () => {
  it("B-1: WebSocketsTransportFactory works on Node 20 with headers, abnormal close 4001, max_size, EOF idempotency", async () => {
    let seenAuth = "";
    let seenBeta = "";
    const srv = await startMockWsServer((sock, req) => {
      seenAuth = String(req.headers["authorization"] ?? "");
      seenBeta = String(req.headers["openai-beta"] ?? "");
      parseClientFrames(sock, () => {
        // After receiving session.update, send session.created then abnormal close 4001
        sendWsText(sock, {
          type: "session.created",
          session: { id: "s_abn", model: "gpt-realtime" },
        });
        sendWsClose(sock, 4001, "upstream_drop");
      });
    });

    try {
      const client = new OpenAIRealtimeClient({
        model: "gpt-realtime",
        api_key: "sk-node20-test",
        api_mode: "beta",
        base_url: srv.url,
      });
      const bridge = new RealtimeSessionBridge({ client, session_id: "sess_b1" });
      await bridge.start();
      const events: string[] = [];
      let errCat = "";
      let endCode: number | null = null;
      let endClean = true;
      for await (const ev of bridge.events()) {
        events.push(ev.constructor.name);
        if (ev instanceof RealtimeErrorEvent) errCat = ev.category;
        if (ev instanceof RealtimeSessionEnded) {
          endCode = ev.code;
          endClean = ev.clean;
        }
      }
      expect(seenAuth).toBe("Bearer sk-node20-test");
      expect(seenBeta).toBe("realtime=v1");
      expect(events).toEqual([
        "HistorySeedApplied",
        "RealtimeSessionStarted",
        "RealtimeErrorEvent",
        "RealtimeSessionEnded",
      ]);
      expect(errCat).toBe("auth");
      expect(endCode).toBe(4001);
      expect(endClean).toBe(false);
    } finally {
      await srv.close();
    }

    // max_size (1009), send_text on closed socket, idempotent recv_text() after EOF
    const srv2 = await startMockWsServer((sock) => {
      parseClientFrames(sock, () => {
        sendWsText(sock, "x".repeat(512));
      });
    });
    try {
      const factory = new WebSocketsTransportFactory({ max_size: 64 });
      const ws = await factory.connect(srv2.url, { headers: {} });
      await ws.send_text("ping");
      await expect(ws.recv_text()).rejects.toThrow(/max_size/i);
      // Subsequent recv_text after EOF returns null idempotently without hanging
      expect(await ws.recv_text()).toBeNull();
      expect(await ws.recv_text()).toBeNull();
      // send_text on closed socket throws RealtimeSessionClosedError
      await expect(ws.send_text("late")).rejects.toThrow(RealtimeSessionClosedError);
    } finally {
      await srv2.close();
    }
  });

  it("B-2: bridge.events() early break does not deadlock and _WakeSignal does not leak", async () => {
    const sockets: net.Socket[] = [];
    const srv = await startMockWsServer((sock) => {
      sockets.push(sock);
      parseClientFrames(sock, () => {
        sendWsText(sock, {
          type: "session.created",
          session: { id: "s_brk", model: "gpt-realtime" },
        });
        sendWsText(sock, {
          type: "input_audio_buffer.committed",
          item_id: "u_item_1",
        });
        // Keep connection open (server stays idle) to test early break deadlock!
      });
    });

    try {
      const client = new OpenAIRealtimeClient({
        model: "gpt-realtime",
        api_key: "sk-brk",
        base_url: srv.url,
      });
      const bridge = new RealtimeSessionBridge({ client, session_id: "sess_b2" });
      await bridge.start();
      const breakPromise = (async () => {
        for await (const ev of bridge.events()) {
          if (ev instanceof SessionWriteBackEvent) {
            break;
          }
        }
        return "CLEAN_EXIT";
      })();
      const result = await Promise.race([
        breakPromise,
        new Promise<string>((r) => setTimeout(() => r("DEADLOCK_TIMEOUT"), 2000)),
      ]);
      expect(result).toBe("CLEAN_EXIT");
      await bridge.end_call();
    } finally {
      for (const s of sockets) s.destroy();
      await srv.close();
    }

    // _WakeSignal zero resolver leak across 100 rapid frames
    const srv3 = await startMockWsServer((sock) => {
      parseClientFrames(sock, () => {
        sendWsText(sock, { type: "session.created", session: { id: "s_leak", model: "gpt-realtime" } });
        sendWsText(sock, { type: "response.created", response: { id: "r1" } });
        for (let i = 0; i < 100; i++) {
          sendWsText(sock, {
            type: "response.output_audio_transcript.delta",
            response_id: "r1",
            item_id: "a1",
            delta: "d",
          });
        }
        sendWsClose(sock, 1000, "done");
      });
    });
    try {
      const client = new OpenAIRealtimeClient({ model: "gpt-realtime", base_url: srv3.url });
      const bridge = new RealtimeSessionBridge({ client, session_id: "sess_leak" });
      await bridge.start();
      let deltas = 0;
      for await (const ev of bridge.events()) {
        if (ev.constructor.name === "AssistantTranscriptDelta") deltas++;
      }
      expect(deltas).toBe(100);
      const wake = (bridge as unknown as { _side_wake?: { _resolvers?: Set<unknown> } })._side_wake;
      expect(wake?._resolvers?.size ?? 0).toBe(0);
    } finally {
      await srv3.close();
    }
  });

  it("M-1: stable_compaction JSON roundtrip, float formatting (1e-5/-0.0/1e16), plan() prepares N times", () => {
    const cfg = new ProjectionConfig();
    const policy0 = new CompactionPolicy();
    const p = stable_compaction.parameters(cfg, policy0);
    const d1 = stable_compaction.digest(p);
    const d2 = stable_compaction.digest(JSON.parse(JSON.stringify(p)));
    expect(d1).toBe(d2);
    expect(d1).toBe("e6754c3763c90ee5805ac8b7b1f8b2e1bf0ec1326bb9681260544ac5daa18b11");

    // Exact Python float digest match for 1e-5, -0.0, and 1e16
    expect(
      stable_compaction.message_digest({ role: "user", content: [{ s: 1e-5 }] }),
    ).toBe("7f9796663436ef593c06908fd8f052169d8662fdb9d7c6cb1f386d2313206f22");
    expect(
      stable_compaction.message_digest({ role: "user", content: [{ s: -0.0 }] }),
    ).toBe("db01671495c593598d3032c13e767eb9594de3571207b9d8b5be31cfd028b596");
    expect(
      stable_compaction.message_digest({ role: "user", content: [{ s: 1e16 }] }),
    ).toBe("0c151046e597fa8c7fdd8d178040d457e1dde6883f7f0a8bd6d4b511409158ef");

    // plan() prepares each message at most once (N, not 2N)
    let calls = 0;
    const msgs = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}`,
    }));
    const policy = new CompactionPolicy({ enabled: true, reserved_tail_messages: 4 });
    const fmt = () => "";
    const state = stable_compaction.initial_state(cfg, policy, msgs, null, { format_metadata: fmt });
    stable_compaction.plan(cfg, policy, msgs, null, state, {
      format_metadata: fmt,
      window_usable: 1000,
      fixed_overhead_tokens: 0,
      force: true,
      prepare_message: (m: Record<string, unknown>) => {
        calls++;
        return m;
      },
    });
    expect(calls).toBe(20);
  });

  it("M-2: callable signature arrow capture, input param, has_object_rest stream_sink, record_dispatch async error", async () => {
    const arrowSig = parse_callable_signature(
      ((city: string) => ((a: string, b: string) => a + b)(city, "x")) as (...a: unknown[]) => unknown,
    );
    expect(arrowSig.kind).toBe("positional");
    expect(arrowSig.params.map((p: { name: string }) => p.name)).toEqual(["city"]);

    let seenType = "";
    function echoInput(input: string) {
      seenType = typeof input;
      return { seenType, input };
    }
    const baseCtx = new ToolContext({
      user_id: "u1",
      session_id: "s1",
      function_name: "echoInput",
      tool_domains: [],
    });
    await kwargs_adapter(echoInput as never)({ input: "hello" }, baseCtx);
    expect(seenType).toBe("string");

    let sawSink = false;
    function restTool({ ...rest }: Record<string, unknown>) {
      sawSink = typeof rest.stream_sink === "function";
      return { sawSink };
    }
    const sinkCtx = new ToolContext({
      user_id: "u1",
      session_id: "s1",
      function_name: "restTool",
      tool_domains: [],
      stream_sink: () => undefined,
    });
    await kwargs_adapter(restTool as never)({ a: 1 }, sinkCtx);
    expect(sawSink).toBe(true);

    // ToolContext.record_dispatch catches async Promise rejection (no unhandledRejection)
    const failingStore = {
      record_dispatch: async () => {
        throw new Error("boom");
      },
    };
    const ctx = new ToolContext({
      user_id: "u1",
      session_id: "s1",
      function_name: "tool",
      tool_domains: [],
      runtime: { run_store: failingStore },
      run_id: "r1",
      tool_call_id: "tc1",
    });
    expect(() => ctx.record_dispatch({ status: "running" })).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
  });

  it("M-3: OpenAI Beta empty-string name fallback and top-level exports", async () => {
    expect(typeof WebSocketsTransportFactory).toBe("function");
    expect(typeof format_history_as_instructions).toBe("function");
    expect(sdk.__all__).toContain("WebSocketsTransportFactory");
    expect(sdk.__all__).toContain("format_history_as_instructions");
    expect(sdk.__all__).toContain("RealtimeHistoryItem");

    const srv = await startMockWsServer((sock) => {
      parseClientFrames(sock, () => {
        sendWsText(sock, { type: "session.created", session: { id: "s_beta", model: "gpt-4o-realtime" } });
        sendWsText(sock, {
          type: "response.output_item.added",
          item: { type: "function_call", id: "i1", call_id: "call_empty_name", name: "get_weather" },
        });
        // Server sends empty string name: "" on arguments.done -> must fall back to call_names ("get_weather")!
        sendWsText(sock, {
          type: "response.function_call_arguments.done",
          call_id: "call_empty_name",
          name: "",
          arguments: "{\"city\":\"Tokyo\"}",
        });
        sendWsClose(sock, 1000, "done");
      });
    });

    try {
      const client = new OpenAIRealtimeClient({
        model: "gpt-4o-realtime",
        api_mode: "beta",
        base_url: srv.url,
      });
      const session = await client.connect(new RealtimeSessionConfig());
      const reqs: RealtimeToolCallRequested[] = [];
      for await (const ev of session.events()) {
        if (ev instanceof RealtimeToolCallRequested) reqs.push(ev);
      }
      expect(reqs.length).toBe(1);
      expect(reqs[0].call_id).toBe("call_empty_name");
      expect(reqs[0].name).toBe("get_weather");
      expect(reqs[0].arguments).toBe("{\"city\":\"Tokyo\"}");
    } finally {
      await srv.close();
    }
  });

  it("B-1 clean local close: custom transport throwing code 1000 during closing emits clean SessionEnded without Error", async () => {
    let releaseRecv!: () => void;
    const recvBlocked = new Promise<void>((r) => {
      releaseRecv = r;
    });
    let closedCode: number | null = null;
    const customFactory = {
      async connect() {
        return {
          async send_text() {},
          async recv_text(): Promise<string | null> {
            await recvBlocked;
            const err = new Error("local close 1000");
            (err as unknown as Record<string, unknown>)["code"] = 1000;
            (err as unknown as Record<string, unknown>)["reason"] = "client_done";
            throw err;
          },
          async close(code = 1000) {
            closedCode = code;
            releaseRecv();
          },
          get close_code() {
            return closedCode;
          },
          get close_reason() {
            return "client_done";
          },
        };
      },
    };
    const client = new OpenAIRealtimeClient({
      model: "gpt-realtime",
      api_key: "sk-clean",
      transport: customFactory,
    });
    const session = await client.connect(new RealtimeSessionConfig());
    const events: string[] = [];
    let endedClean = false;
    const iterPromise = (async () => {
      for await (const ev of session.events()) {
        events.push(ev.constructor.name);
        if (ev instanceof RealtimeSessionEnded) endedClean = ev.clean;
      }
    })();
    await new Promise((r) => setTimeout(r, 10));
    await session.close({ reason: "client_close", code: 1000, detail: "client_done" });
    await iterPromise;
    expect(events).toEqual(["RealtimeSessionEnded"]);
    expect(endedClean).toBe(true);
    expect(session.state).toBe("closed");
  });
});
