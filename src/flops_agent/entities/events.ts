/**
 * Framework agent-loop event vocabulary.
 *
 * Mirror of Python `flops_agent/entities/events.py`.
 */

const BuiltinError = globalThis.Error;

export class TextDelta {
  text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export class ReasoningDelta {
  text: string | null;
  phase: string;
  constructor(text: string | null = null, phaseOrOptions: string | { phase?: string } = "delta") {
    this.text = text;
    this.phase = typeof phaseOrOptions === "string" ? phaseOrOptions : (phaseOrOptions.phase ?? "delta");
  }
}

export class ToolCallStarted {
  index: number;
  name: string;
  constructor(index: number, name: string) {
    this.index = index;
    this.name = name;
  }
}

export class ToolCallArgsDelta {
  index: number;
  args_delta: string;
  constructor(index: number, args_delta: string) {
    this.index = index;
    this.args_delta = args_delta;
  }
}

export class ToolCallReady {
  index: number;
  name: string;
  arguments: string;
  constructor(index: number, name: string, arguments_: string) {
    this.index = index;
    this.name = name;
    this.arguments = arguments_;
  }
}

export class ToolExecuting {
  index: number;
  constructor(index: number) {
    this.index = index;
  }
}

export class ToolResultDelta {
  index: number;
  delta: Record<string, unknown>;
  constructor(index: number, delta: Record<string, unknown>) {
    this.index = index;
    this.delta = delta;
  }
}

export class ToolResult {
  index: number;
  name: string;
  result: unknown;
  ok: boolean;
  constructor(index: number, name: string, result: unknown, ok: boolean = true) {
    this.index = index;
    this.name = name;
    this.result = result;
    this.ok = ok;
  }
}

export class StepCompleted {
  step: number;
  constructor(step: number = -1) {
    this.step = step;
  }
}

export class LoopFinished {
  reason: string;
  pending_input_count: unknown;
  constructor(
    reasonOrOptions: string | { reason?: string; pending_input_count?: unknown } = "stop",
    pending_input_count: unknown = null,
  ) {
    if (typeof reasonOrOptions === "object" && reasonOrOptions !== null) {
      this.reason = reasonOrOptions.reason ?? "stop";
      this.pending_input_count = reasonOrOptions.pending_input_count ?? null;
    } else {
      this.reason = reasonOrOptions;
      this.pending_input_count = pending_input_count;
    }
  }
}

export class Suspended {
  marker: Record<string, unknown>;
  constructor(marker?: Record<string, unknown>) {
    this.marker = marker ? { ...marker } : {};
  }
}

export interface InteractionRequestedOptions {
  kind: string;
  index: number;
  tool_name: string;
  tool_call_id: string;
  payload?: Record<string, unknown>;
}

export class InteractionRequested {
  kind: string;
  index: number;
  tool_name: string;
  tool_call_id: string;
  payload: Record<string, unknown>;

  constructor(
    kindOrOptions: string | InteractionRequestedOptions,
    index?: number,
    tool_name?: string,
    tool_call_id?: string,
    payload?: Record<string, unknown>,
  ) {
    if (typeof kindOrOptions === "object" && kindOrOptions !== null) {
      this.kind = kindOrOptions.kind;
      this.index = kindOrOptions.index;
      this.tool_name = kindOrOptions.tool_name;
      this.tool_call_id = kindOrOptions.tool_call_id;
      this.payload = kindOrOptions.payload ? { ...kindOrOptions.payload } : {};
    } else {
      this.kind = kindOrOptions;
      this.index = index ?? 0;
      this.tool_name = tool_name ?? "";
      this.tool_call_id = tool_call_id ?? "";
      this.payload = payload ? { ...payload } : {};
    }
  }
}

export interface InteractionResolvedOptions {
  kind: string;
  tool_name: string;
  tool_call_id: string;
  result?: unknown;
}

export class InteractionResolved {
  kind: string;
  tool_name: string;
  tool_call_id: string;
  result: unknown;

  constructor(
    kindOrOptions: string | InteractionResolvedOptions,
    tool_name?: string,
    tool_call_id?: string,
    result: unknown = null,
  ) {
    if (typeof kindOrOptions === "object" && kindOrOptions !== null) {
      this.kind = kindOrOptions.kind;
      this.tool_name = kindOrOptions.tool_name;
      this.tool_call_id = kindOrOptions.tool_call_id;
      this.result = kindOrOptions.result ?? null;
    } else {
      this.kind = kindOrOptions;
      this.tool_name = tool_name ?? "";
      this.tool_call_id = tool_call_id ?? "";
      this.result = result;
    }
  }
}

export class Cancelled {
  constructor() {}
}

export class Error {
  message: string;
  exc: unknown;

  constructor(message: string, excOrOptions?: unknown) {
    this.message = message;
    if (
      excOrOptions !== null &&
      typeof excOrOptions === "object" &&
      !(excOrOptions instanceof BuiltinError) &&
      Object.prototype.hasOwnProperty.call(excOrOptions, "exc")
    ) {
      this.exc = (excOrOptions as { exc?: unknown }).exc ?? null;
    } else {
      this.exc = excOrOptions ?? null;
    }
  }
}

export interface LLMStreamRetryingOptions {
  attempt: number;
  max_attempts: number;
  backoff_s: number;
  partial_len?: number;
  exc_type?: string;
}

export class LLMStreamRetrying {
  attempt: number;
  max_attempts: number;
  backoff_s: number;
  partial_len: number;
  exc_type: string;

  constructor(
    attemptOrOptions: number | LLMStreamRetryingOptions,
    max_attempts?: number,
    backoff_s?: number,
    partial_len: number = 0,
    exc_type: string = "",
  ) {
    if (typeof attemptOrOptions === "object" && attemptOrOptions !== null) {
      this.attempt = attemptOrOptions.attempt;
      this.max_attempts = attemptOrOptions.max_attempts;
      this.backoff_s = attemptOrOptions.backoff_s;
      this.partial_len = attemptOrOptions.partial_len ?? 0;
      this.exc_type = attemptOrOptions.exc_type ?? "";
    } else {
      this.attempt = attemptOrOptions;
      this.max_attempts = max_attempts ?? 0;
      this.backoff_s = backoff_s ?? 0;
      this.partial_len = partial_len;
      this.exc_type = exc_type;
    }
  }
}

export class HistoryChanged {
  revision: number;
  message_count: number;

  constructor(
    revision: number,
    messageCountOrOptions: number | { message_count?: number } = 0,
  ) {
    this.revision = revision;
    this.message_count =
      typeof messageCountOrOptions === "number"
        ? messageCountOrOptions
        : (messageCountOrOptions.message_count ?? 0);
  }
}

export class ProductEvent {
  kind: string;
  payload: Record<string, unknown>;
  ensure_ascii: boolean;

  constructor(
    kind: string,
    payload: Record<string, unknown>,
    ensureAsciiOrOptions: boolean | { ensure_ascii?: boolean } = true,
  ) {
    this.kind = kind;
    this.payload = payload;
    this.ensure_ascii =
      typeof ensureAsciiOrOptions === "boolean"
        ? ensureAsciiOrOptions
        : (ensureAsciiOrOptions.ensure_ascii ?? true);
  }
}

export type AgentEvent =
  | TextDelta
  | ReasoningDelta
  | ToolCallStarted
  | ToolCallArgsDelta
  | ToolCallReady
  | ToolExecuting
  | ToolResultDelta
  | ToolResult
  | StepCompleted
  | LoopFinished
  | Suspended
  | InteractionRequested
  | InteractionResolved
  | Cancelled
  | Error
  | LLMStreamRetrying
  | HistoryChanged
  | ProductEvent;
