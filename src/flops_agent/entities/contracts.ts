/**
 * Provider-neutral contracts at the framework's extension boundaries.
 *
 * Mirror of Python `flops_agent/entities/contracts.py`.
 */

export type JSONScalar = null | boolean | number | string;
export type JSONValue = JSONScalar | JSONValue[] | { [key: string]: JSONValue };
export type JSONMapping = { [key: string]: JSONValue };
export type ToolArguments = Record<string, unknown>;
export type DispatchRecord = Record<string, unknown>;

export class ToolFunction {
  name: string;
  arguments: string;

  constructor(name: string = "", arguments_: string = "{}") {
    this.name = name;
    this.arguments = arguments_;
  }
}

export interface ToolCallOptions {
  id?: string | null;
  function?: ToolFunction;
  type?: "function";
}

export class ToolCall {
  id: string | null;
  function: ToolFunction;
  type: "function";

  constructor(
    idOrOptions: string | null | ToolCallOptions = null,
    fn?: ToolFunction,
    type: "function" = "function",
  ) {
    if (idOrOptions !== null && typeof idOrOptions === "object") {
      this.id = idOrOptions.id ?? null;
      this.function = idOrOptions.function ?? new ToolFunction();
      this.type = idOrOptions.type ?? "function";
    } else {
      this.id = idOrOptions ?? null;
      this.function = fn ?? new ToolFunction();
      this.type = type;
    }
  }
}

export interface OpenAIToolCall {
  id: string | null;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export class TextStreamChunk {
  readonly text: string;
  readonly kind = "text" as const;

  constructor(textOrOptions: string | { text: string }) {
    this.text = typeof textOrOptions === "string" ? textOrOptions : textOrOptions.text;
    Object.freeze(this);
  }
}

export class ReasoningStreamChunk {
  readonly text: string;
  readonly kind = "reasoning" as const;

  constructor(textOrOptions: string | { text: string }) {
    this.text = typeof textOrOptions === "string" ? textOrOptions : textOrOptions.text;
    Object.freeze(this);
  }
}

export interface ToolCallStreamChunkOptions {
  index?: number;
  id?: string | null;
  name?: string | null;
  arguments_delta?: string | null;
}

export class ToolCallStreamChunk {
  readonly index: number;
  readonly id: string | null;
  readonly name: string | null;
  readonly arguments_delta: string | null;
  readonly kind = "tool_call" as const;

  constructor(
    indexOrOptions: number | (ToolCallStreamChunkOptions & { index: number }),
    idOrOptions?: string | null | ToolCallStreamChunkOptions,
    name?: string | null,
    arguments_delta?: string | null,
  ) {
    if (typeof indexOrOptions === "object" && indexOrOptions !== null) {
      this.index = indexOrOptions.index;
      this.id = indexOrOptions.id ?? null;
      this.name = indexOrOptions.name ?? null;
      this.arguments_delta = indexOrOptions.arguments_delta ?? null;
    } else {
      this.index = indexOrOptions;
      if (idOrOptions !== null && typeof idOrOptions === "object") {
        this.id = idOrOptions.id ?? null;
        this.name = idOrOptions.name ?? null;
        this.arguments_delta = idOrOptions.arguments_delta ?? null;
      } else {
        this.id = idOrOptions ?? null;
        this.name = name ?? null;
        this.arguments_delta = arguments_delta ?? null;
      }
    }
    Object.freeze(this);
  }
}

export interface FinishStreamChunkOptions {
  reason?: string | null;
  usage?: JSONMapping | null;
}

export class FinishStreamChunk {
  readonly reason: string | null;
  readonly usage: JSONMapping | null;
  readonly kind = "finish" as const;

  constructor(
    reasonOrOptions?: string | null | FinishStreamChunkOptions,
    usage?: JSONMapping | null,
  ) {
    if (reasonOrOptions !== null && typeof reasonOrOptions === "object") {
      this.reason = reasonOrOptions.reason ?? null;
      this.usage = reasonOrOptions.usage ?? null;
    } else {
      this.reason = reasonOrOptions ?? null;
      this.usage = usage ?? null;
    }
    Object.freeze(this);
  }
}

export class ProviderStreamChunk {
  readonly event: string;
  readonly data: JSONMapping;
  readonly commits_output: boolean;
  readonly kind = "provider" as const;

  constructor(event: string, data: JSONMapping, commits_output: boolean = false) {
    this.event = event;
    this.data = data;
    this.commits_output = commits_output;
    Object.freeze(this);
  }
}

export type StreamChunk =
  | TextStreamChunk
  | ReasoningStreamChunk
  | ToolCallStreamChunk
  | FinishStreamChunk
  | ProviderStreamChunk;

export class ToolOutcome {
  value: unknown;
  ok: boolean;

  constructor(value: unknown, ok: boolean = true) {
    this.value = value;
    this.ok = ok;
  }
}
