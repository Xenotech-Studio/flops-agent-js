/**
 * Round-4 independent acceptance review regression suite for `flops_agent_js`.
 *
 * Covers every JS Round-4 counterexample & parity gap on default Node 20:
 * - R4-JS-1: `stable_compaction.project` with v2 content-digest history, `tail_start > 0`,
 *            and `prepare_message` (encrypted/sealed stored rows) prepares `lazy.full()`
 *            so `messages[tail_start - 1]` is prepared before `prefix_last_message_sha256` check.
 * - R4-JS-2: `parse_callable_signature` handles destructured parameters with defaults
 *            (`({ a } = {})`, `({ query } = { query: "a", limit: 10 })`, nested defaults);
 *            `kwargs_adapter` preserves default param values when `function f(input = "default")`
 *            is invoked with `{}`.
 * - R4-JS-3: `WebSocketsTransportFactory` supports IPv6 `[::1]` literal hostnames;
 *            RFC 6455 1-byte close frame fails with 1002 protocol error, 0-byte close frame
 *            preserves code 1005 (not rewritten to 1000); multi-byte UTF-8 close reason truncates
 *            cleanly on codepoint boundaries; `_extractCleanLocalClose` does NOT swallow
 *            non-close programming errors (e.g. TypeError without `.code`).
 * - R4-JS-4: `bridge.events()` attaches a single reaction per session pull (zero O(K) leak
 *            across repeated idle wakes) and preserves iterator state across early `break` so
 *            re-entering `bridge.events()` resumes cleanly without `RealtimeSessionStateError`;
 *            `seams/realtime_client` exports all 10 Python seam symbols;
 *            `_realtime_wire` handles empty strings `""` with Python `or` fallback semantics.
 */

import * as crypto from "node:crypto";
import * as http from "node:http";
import type * as net from "node:net";
import { describe, expect, it } from "vitest";

import {
  AudioFormat,
  OpenAIRealtimeClient,
  RealtimeCapabilities,
  RealtimeErrorEvent,
  RealtimeErrorPolicy,
  RealtimeSessionBridge,
  RealtimeSessionConfig,
  RealtimeSessionEnded,
  ResponseDone,
  WebSocketsTransportFactory,
} from "../src/flops_agent/index.js";
import { CompactionPolicy, ProjectionConfig } from "../src/flops_agent/engine/compaction.js";
import * as stable_compaction from "../src/flops_agent/engine/stable_compaction.js";
import { OpenAIDialectDecoder } from "../src/flops_agent/providers/_realtime_wire.js";
import * as realtimeSeam from "../src/flops_agent/seams/realtime_client.js";
import { CompactionRecord } from "../src/flops_agent/seams/compaction_store.js";
import { ToolContext, kwargs_adapter } from "../src/flops_agent/tools/registry.js";
import { parse_callable_signature } from "../src/flops_agent/tools/schema.js";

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

async function startWsServer(
  host: string,
  handler: (sock: net.Socket, req: http.IncomingMessage) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer();
  const sockets = new Set<net.Socket>();
  server.on("upgrade", (req, sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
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
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const addr = server.address() as net.AddressInfo;
  const hostFmt = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
  return {
    url: `ws://${hostFmt}:${addr.port}/test`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe("Round-4 JS regressions and parity fixes", () => {
  it("R4-JS-1: stable_compaction.project succeeds on v2 sealed/prepared history with tail_start > 0", () => {
    const cfg = new ProjectionConfig();
    const policy = new CompactionPolicy({ enabled: true, reserved_tail_messages: 4 });
    const fmt = () => "";
    const plainMsgs = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `plain-message-${i}`,
    }));
    const gen0 = stable_compaction.initial_state(cfg, policy, plainMsgs, null, {
      format_metadata: fmt,
    });
    const active = new CompactionRecord({
      id: "sum_v2",
      covers_exclusive_end: 4,
      summary_text: "earlier conversation summary",
    });
    const state = stable_compaction.next_generation(cfg, policy, plainMsgs, gen0, active, {
      format_metadata: fmt,
      target_tokens: 10_000,
      fixed_overhead_tokens: 0,
    });
    expect(state["history_digest_version"]).toBe(2);
    expect(Number(state["tail_start"])).toBe(4);

    // Simulate stored/sealed rows where content is sealed until prepare_message unwraps it
    const sealedMsgs = plainMsgs.map((m) => ({
      role: m.role,
      content: `SEALED:${m.content}`,
    }));
    const unwrap = (m: Record<string, unknown>) => ({
      ...m,
      content: String(m["content"]).replace(/^SEALED:/, ""),
    });

    const proj = stable_compaction.project(cfg, sealedMsgs, active, state, {
      format_metadata: fmt,
      prepare_message: unwrap,
    });
    expect(proj.messages.length).toBeGreaterThan(0);
    expect(proj.messages[0]?.["role"]).toBe("system");
    // Ensure tail messages were unwrapped cleanly
    const lastContent = String(proj.messages[proj.messages.length - 1]?.["content"]);
    expect(lastContent).toBe("plain-message-9");
  });

  it("R4-JS-2: parse_callable_signature destructured defaults and kwargs_adapter empty-object default", async () => {
    function f1({ a }: { a?: string } = {}) {
      return { a };
    }
    const sig1 = parse_callable_signature(f1 as never);
    expect(sig1.kind).toBe("destructured");
    expect(sig1.params).toEqual([{ name: "a", has_default: false, is_rest: false }]);

    function f2({ query }: { query?: string } = { query: "a", limit: 10 } as never) {
      return { query };
    }
    const sig2 = parse_callable_signature(f2 as never);
    expect(sig2.kind).toBe("destructured");
    expect(sig2.params).toEqual([{ name: "query", has_default: false, is_rest: false }]);

    function f3({ a = 1, b: localB = { nested: true }, ...rest }: Record<string, unknown> = {}) {
      return { a, localB, rest };
    }
    const sig3 = parse_callable_signature(f3 as never);
    expect(sig3.kind).toBe("destructured");
    expect(sig3.has_object_rest).toBe(true);
    expect(sig3.params).toEqual([
      { name: "a", has_default: true, is_rest: false },
      { name: "b", has_default: true, is_rest: false },
    ]);

    let received: unknown = null;
    function f5(input = "default") {
      received = input;
      return { got: input, type: typeof input };
    }
    const ctx = new ToolContext({
      user_id: "u1",
      session_id: "s1",
      function_name: "f5",
      tool_domains: [],
    });
    const res = (await kwargs_adapter(f5 as never)({}, ctx)) as { got: unknown; type: string };
    expect(received).toBe("default");
    expect(res).toEqual({ got: "default", type: "string" });
  });

  it("R4-JS-3: IPv6 [::1] WebSocket, 1-byte/0-byte close frames, UTF-8 safe close reason, narrow _extractCleanLocalClose", async () => {
    // 3A: IPv6 literal ws://[::1]:port/test
    const ipv6Srv = await startWsServer("::1", (sock) => {
      sendWsText(sock, "hello-ipv6");
      const closePayload = Buffer.alloc(2);
      closePayload.writeUInt16BE(1000, 0);
      sock.write(encodeServerFrame(0x8, closePayload));
    });
    try {
      expect(ipv6Srv.url).toContain("[::1]");
      const factory = new WebSocketsTransportFactory();
      const ws = await factory.connect(ipv6Srv.url, { headers: {} });
      expect(await ws.recv_text()).toBe("hello-ipv6");
      expect(await ws.recv_text()).toBeNull();
    } finally {
      await ipv6Srv.close();
    }

    // 3B: 1-byte close frame MUST fail as 1002 protocol error (NOT clean 1000)
    const badCloseSrv = await startWsServer("127.0.0.1", (sock) => {
      sock.write(encodeServerFrame(0x8, Buffer.from([0x03])));
    });
    try {
      const ws = await new WebSocketsTransportFactory().connect(badCloseSrv.url, { headers: {} });
      await expect(ws.recv_text()).rejects.toThrow(/protocol error/i);
      expect(ws.close_code).toBe(1002);
    } finally {
      await badCloseSrv.close();
    }

    // 3C: 0-byte close frame preserves code 1005 (NOT rewritten to 1000)
    const emptyCloseSrv = await startWsServer("127.0.0.1", (sock) => {
      sock.write(encodeServerFrame(0x8, Buffer.alloc(0)));
    });
    try {
      const ws = await new WebSocketsTransportFactory().connect(emptyCloseSrv.url, { headers: {} });
      await expect(ws.recv_text()).rejects.toThrow(/1005/);
      expect(ws.close_code).toBe(1005);
    } finally {
      await emptyCloseSrv.close();
    }

    // 3D: Multi-byte UTF-8 close reason truncated cleanly without split UTF-8 bytes
    let serverSeenCloseReason = "";
    const utf8CloseSrv = await startWsServer("127.0.0.1", (sock) => {
      let buf = Buffer.alloc(0);
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length >= 6) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          const len = buf[1]! & 0x7f;
          const off = 2;
          if (opcode === 0x8 && buf.length >= off + (masked ? 4 : 0) + len) {
            const payload = Buffer.from(buf.subarray(off + (masked ? 4 : 0), off + (masked ? 4 : 0) + len));
            if (masked) {
              const mask = buf.subarray(off, off + 4);
              for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
            }
            serverSeenCloseReason = payload.subarray(2).toString("utf8");
            sock.end();
          }
        }
      });
    });
    try {
      const ws = await new WebSocketsTransportFactory().connect(utf8CloseSrv.url, { headers: {} });
      // 50 CJK chars = 150 UTF-8 bytes -> must truncate to 41 CJK chars (123 bytes), zero U+FFFD!
      await ws.close(1000, "中".repeat(50));
      await new Promise((r) => setTimeout(r, 30));
      expect(serverSeenCloseReason.includes("\uFFFD")).toBe(false);
      expect(Buffer.byteLength(serverSeenCloseReason, "utf8")).toBeLessThanOrEqual(123);
      expect(serverSeenCloseReason).toBe("中".repeat(41));
    } finally {
      await utf8CloseSrv.close();
    }

    // 3E: _extractCleanLocalClose must NOT swallow a non-close TypeError thrown while closing
    let releaseRecv!: () => void;
    const recvGate = new Promise<void>((r) => {
      releaseRecv = r;
    });
    const customFactory = {
      async connect() {
        return {
          async send_text() {},
          async recv_text(): Promise<string | null> {
            await recvGate;
            throw new TypeError("decoder_bug_not_a_close");
          },
          async close() {
            releaseRecv();
          },
          get close_code() {
            return 1000;
          },
          get close_reason() {
            return "client_done";
          },
        };
      },
    };
    const client = new OpenAIRealtimeClient({
      model: "gpt-realtime",
      api_key: "sk-test",
      transport: customFactory,
    });
    const session = await client.connect(new RealtimeSessionConfig());
    const evNames: string[] = [];
    let endedClean = true;
    const p = (async () => {
      for await (const ev of session.events()) {
        evNames.push(ev.constructor.name);
        if (ev instanceof RealtimeSessionEnded) endedClean = ev.clean;
      }
    })();
    await new Promise((r) => setTimeout(r, 10));
    await session.close({ reason: "client_close", code: 1000, detail: "client_done" });
    await p;
    expect(evNames).toContain("RealtimeErrorEvent");
    expect(endedClean).toBe(false);
  });

  it("R4-JS-4: bridge repeated idle wakes, re-entering events() after early break, seams/realtime_client, and wire empty-string fallbacks", async () => {
    // 4A: seams/realtime_client exposes all 10 Python seam names
    expect(realtimeSeam.__all__).toHaveLength(10);
    expect(typeof realtimeSeam.RealtimeClient).toBe("function");
    expect(typeof realtimeSeam.RealtimeSession).toBe("function");
    expect(typeof realtimeSeam.WebSocketsTransportFactory).toBe("function");

    // 4B: _realtime_wire empty string fallbacks (6 sites in response.done & error)
    const dec = new OpenAIDialectDecoder({
      provider: "openai_realtime",
      model: "gpt-realtime",
      capabilities: new RealtimeCapabilities({
        provider: "openai_realtime",
        protocol_mode: "ga",
      }),
      error_policy: new RealtimeErrorPolicy(),
      output_audio_format: new AudioFormat(),
    });
    const doneEvs = dec.decode_frame(
      JSON.stringify({
        type: "response.done",
        response_id: "fallback_rid",
        response: {
          id: "",
          status: "failed",
          status_details: { error: { code: "", message: "" } },
        },
      }),
      { seeded_call_ids: new Set() },
    );
    const errEv = doneEvs.find((e) => e instanceof RealtimeErrorEvent) as RealtimeErrorEvent;
    const respDone = doneEvs.find((e) => e instanceof ResponseDone) as ResponseDone;
    expect(errEv.message).toBe("response_failed");
    expect(errEv.code).toBeNull();
    expect(respDone.response_id).toBe("fallback_rid");

    const topErrEvs = dec.decode_frame(
      JSON.stringify({
        type: "error",
        code: "rate_limit_exceeded",
        message: "top_level_msg",
        event_id: "ev_top",
        error: { code: "", message: "", event_id: "" },
      }),
      { seeded_call_ids: new Set() },
    );
    const topErr = topErrEvs[0] as RealtimeErrorEvent;
    expect(topErr.code).toBe("rate_limit_exceeded");
    expect(topErr.message).toBe("top_level_msg");
    expect(topErr.event_id).toBe("ev_top");

    // 4C: bridge early break WITHOUT closing + re-entering events() + repeated idle wakes
    const sockets: net.Socket[] = [];
    const srv = await startWsServer("127.0.0.1", (sock) => {
      sockets.push(sock);
      sendWsText(sock, { type: "session.created", session: { id: "s_reenter", model: "gpt-realtime" } });
      // Keep socket idle for send_text wakes and re-entry
    });
    try {
      const client = new OpenAIRealtimeClient({ model: "gpt-realtime", api_key: "sk-re", base_url: srv.url });
      const bridge = new RealtimeSessionBridge({ client, session_id: "sess_r4_reenter" });
      await bridge.start();

      // Break early on HistorySeedApplied (while socket is still open & idle)
      const firstPass: string[] = [];
      for await (const ev of bridge.events()) {
        firstPass.push(ev.constructor.name);
        if (ev.constructor.name === "HistorySeedApplied") break;
      }
      expect(firstPass).toEqual(["HistorySeedApplied"]);

      // Re-enter bridge.events() on the same open bridge — MUST NOT throw RealtimeSessionStateError!
      // Fire 20 rapid send_text wakes while server socket stays idle
      const secondPass: string[] = [];
      const consumer = (async () => {
        for await (const ev of bridge.events()) {
          secondPass.push(ev.constructor.name);
          if (secondPass.filter((n) => n === "SessionWriteBackEvent").length >= 20) {
            break;
          }
        }
      })();
      for (let i = 0; i < 20; i++) {
        await bridge.send_text(`msg-${i}`, { trigger_response: false });
      }
      const outcome = await Promise.race([
        consumer.then(() => "OK"),
        new Promise<string>((r) => setTimeout(() => r("TIMEOUT"), 3000)),
      ]);
      expect(outcome).toBe("OK");
      expect(secondPass.filter((n) => n === "SessionWriteBackEvent").length).toBe(20);
      await bridge.end_call();
    } finally {
      for (const s of sockets) s.destroy();
      await srv.close();
    }
  });
});
