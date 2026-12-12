import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FinishStreamChunk,
  OpenAIHttpError,
  OpenAIStreamClient,
  ReasoningStreamChunk,
  TextStreamChunk,
  ToolCallStreamChunk,
} from "../src/index.js";

describe("OpenAIStreamClient over real local HTTP SSE", () => {
  let server: http.Server;
  let baseUrl: string;
  let lastRequestBody: Record<string, unknown> | null = null;
  let lastAuthHeader: string | undefined;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      lastAuthHeader = req.headers["authorization"];
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        lastRequestBody = JSON.parse(raw || "{}");
        if (lastRequestBody?.["model"] === "err-500") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "upstream boom" }));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const frames = [
          { choices: [{ delta: { reasoning_content: "pondering..." } }] },
          { choices: [{ delta: { content: "Hello " } }] },
          { choices: [{ delta: { content: "SSE!" } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: "call_1", function: { name: "search", arguments: '{"q":"ts"}' } }],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ];
        for (const f of frames) {
          res.write(`data: ${JSON.stringify(f)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("streams reasoning, text, tool_calls, and usage chunks from a real HTTP endpoint", async () => {
    const client = new OpenAIStreamClient("test-key", { model: "gpt-test", base_url: baseUrl });
    const stream = await client.acompletion({ messages: [{ role: "user", content: "hi" }] });
    const chunks = [];
    for await (const c of stream) {
      chunks.push(c);
    }

    expect(lastAuthHeader).toBe("Bearer test-key");
    expect(lastRequestBody?.["stream"]).toBe(true);
    expect(lastRequestBody?.["stream_options"]).toEqual({ include_usage: true });
    expect(chunks[0]).toBeInstanceOf(ReasoningStreamChunk);
    expect(chunks[1]).toBeInstanceOf(TextStreamChunk);
    expect(chunks[2]).toBeInstanceOf(TextStreamChunk);
    expect(chunks[3]).toBeInstanceOf(ToolCallStreamChunk);
    expect(chunks[4]).toBeInstanceOf(FinishStreamChunk);
    expect((chunks[4] as FinishStreamChunk).usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  });

  it("raises OpenAIHttpError with status_code on non-2xx responses", async () => {
    const client = new OpenAIStreamClient("test-key", { model: "err-500", base_url: baseUrl });
    const stream = await client.acompletion({ messages: [{ role: "user", content: "fail" }] });
    let caught: unknown = null;
    try {
      for await (const _ of stream) {
        // consume
      }
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OpenAIHttpError);
    expect((caught as OpenAIHttpError).status_code).toBe(500);
  });
});
