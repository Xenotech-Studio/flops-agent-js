/**
 * A starter LLM client: supply an OpenAI-compatible key and run.
 *
 * Mirror of Python `flops_agent/providers/openai.py`.
 * Uses Node.js built-in `fetch` and `ReadableStream` (no extra HTTP dependency).
 */
import {
  FinishStreamChunk,
  type JSONMapping,
  ReasoningStreamChunk,
  type StreamChunk,
  TextStreamChunk,
  ToolCallStreamChunk,
} from "../entities/contracts.js";
import type { LLMStreamClient } from "../seams/llm_client.js";

function _as_dict(x: unknown): Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : {};
}

function _string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function _chunks_from_json(obj: Record<string, unknown>): StreamChunk[] {
  const chunks: StreamChunk[] = [];
  const raw_choices = obj["choices"];
  const choices = Array.isArray(raw_choices) ? raw_choices : [];
  for (const raw_choice of choices.slice(0, 1)) {
    const ch = _as_dict(raw_choice);
    const d = _as_dict(ch["delta"]);
    const content = _string(d["content"]);
    if (content) {
      chunks.push(new TextStreamChunk(content));
    }
    const reasoning = _string(d["reasoning_content"]);
    if (reasoning) {
      chunks.push(new ReasoningStreamChunk(reasoning));
    }
    const raw_calls = d["tool_calls"];
    const calls = Array.isArray(raw_calls) ? raw_calls : [];
    for (const raw_call of calls) {
      const call = _as_dict(raw_call);
      const raw_index = call["index"];
      const index = typeof raw_index === "number" && Number.isInteger(raw_index) ? raw_index : 0;
      const fn = _as_dict(call["function"]);
      chunks.push(
        new ToolCallStreamChunk(index, {
          id: _string(call["id"]),
          name: _string(fn["name"]),
          arguments_delta: _string(fn["arguments"]),
        }),
      );
    }
  }

  const first_choice = choices.length > 0 ? _as_dict(choices[0]) : {};
  const reason = _string(first_choice["finish_reason"]);
  const raw_usage = obj["usage"];
  const usage =
    raw_usage !== null && typeof raw_usage === "object" && !Array.isArray(raw_usage)
      ? (raw_usage as JSONMapping)
      : null;
  if (reason !== null || usage !== null) {
    chunks.push(new FinishStreamChunk({ reason, usage }));
  }
  return chunks;
}

export class OpenAIHttpError extends Error {
  readonly status_code: number;
  readonly body: string;

  constructor(status_code: number, message: string, body: string = "") {
    super(message);
    this.name = "OpenAIHttpError";
    this.status_code = status_code;
    this.body = body;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface OpenAIStreamClientOptions {
  api_key?: string;
  model: string;
  base_url?: string;
  timeout?: number;
  fetch_impl?: typeof fetch;
  extra_headers?: Record<string, string>;
}

export class OpenAIStreamClient implements LLMStreamClient {
  api_key: string;
  model: string;
  base_url: string;
  timeout: number;
  private readonly _fetch: typeof fetch;
  private readonly _extra_headers: Record<string, string>;

  constructor(
    apiKeyOrOptions: string | OpenAIStreamClientOptions,
    options?: Omit<OpenAIStreamClientOptions, "api_key">,
  ) {
    if (typeof apiKeyOrOptions === "object" && apiKeyOrOptions !== null) {
      this.api_key = apiKeyOrOptions.api_key ?? "";
      this.model = apiKeyOrOptions.model;
      this.base_url = (apiKeyOrOptions.base_url ?? "https://api.openai.com/v1").replace(/\/+$/, "");
      this.timeout = apiKeyOrOptions.timeout ?? 120.0;
      this._fetch = apiKeyOrOptions.fetch_impl ?? globalThis.fetch;
      this._extra_headers = { ...(apiKeyOrOptions.extra_headers ?? {}) };
    } else {
      if (!options || !options.model) {
        throw new Error("OpenAIStreamClient requires model");
      }
      this.api_key = apiKeyOrOptions;
      this.model = options.model;
      this.base_url = (options.base_url ?? "https://api.openai.com/v1").replace(/\/+$/, "");
      this.timeout = options.timeout ?? 120.0;
      this._fetch = options.fetch_impl ?? globalThis.fetch;
      this._extra_headers = { ...(options.extra_headers ?? {}) };
    }
    if (typeof this._fetch !== "function") {
      throw new Error("OpenAIStreamClient requires global fetch (Node.js >= 18) or fetch_impl");
    }
  }

  async acompletion(request: Record<string, unknown> = {}): Promise<AsyncIterableIterator<StreamChunk>> {
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(request)) {
      if (k === "signal") {
        continue;
      }
      if (v !== null && v !== undefined) {
        body[k] = v;
      }
    }
    if (!("model" in body)) {
      body["model"] = this.model;
    }
    body["stream"] = true;
    if (!("stream_options" in body)) {
      body["stream_options"] = { include_usage: true };
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this._extra_headers,
    };
    if (this.api_key) {
      headers["Authorization"] = `Bearer ${this.api_key}`;
    }
    const baseOverride = typeof body["api_base"] === "string" ? body["api_base"].replace(/\/+$/, "") : null;
    if (baseOverride) {
      delete body["api_base"];
    }
    const url = `${baseOverride || this.base_url}/chat/completions`;
    const externalSignal = request["signal"] instanceof AbortSignal ? request["signal"] : undefined;

    const fetchFn = this._fetch;
    const timeoutMs = Math.max(1, Math.round(this.timeout * 1000));

    async function* _gen(): AsyncIterableIterator<StreamChunk> {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      const onExternalAbort = (): void => {
        controller.abort();
      };
      if (externalSignal) {
        if (externalSignal.aborted) {
          clearTimeout(timer);
          controller.abort();
        } else {
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }

      try {
        const resp = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!resp.ok) {
          let errBody = "";
          try {
            errBody = await resp.text();
          } catch {
            // ignore
          }
          throw new OpenAIHttpError(
            resp.status,
            `HTTP ${resp.status} ${resp.statusText}${errBody ? `: ${errBody.slice(0, 300)}` : ""}`,
            errBody,
          );
        }

        if (!resp.body) {
          return;
        }

        const reader = resp.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.startsWith("data:")) {
                continue;
              }
              const payload = line.slice("data:".length).trim();
              if (payload === "[DONE]") {
                return;
              }
              let obj: unknown;
              try {
                obj = JSON.parse(payload);
              } catch {
                continue;
              }
              if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
                continue;
              }
              for (const chunk of _chunks_from_json(obj as Record<string, unknown>)) {
                yield chunk;
              }
            }
          }
          // Flush trailing buffered line if any
          const trailing = (buffer + decoder.decode()).trim();
          if (trailing.startsWith("data:")) {
            const payload = trailing.slice("data:".length).trim();
            if (payload && payload !== "[DONE]") {
              try {
                const obj = JSON.parse(payload);
                if (obj && typeof obj === "object" && !Array.isArray(obj)) {
                  for (const chunk of _chunks_from_json(obj as Record<string, unknown>)) {
                    yield chunk;
                  }
                }
              } catch {
                // ignore malformed trailing line
              }
            }
          }
        } finally {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
        }
      } catch (err) {
        if (timedOut) {
          const timeoutErr = new Error(`OpenAIStreamClient request timed out after ${timeoutMs}ms`);
          timeoutErr.name = "ReadTimeout";
          throw timeoutErr;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
    }

    return _gen();
  }
}
