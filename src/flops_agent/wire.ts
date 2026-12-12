/**
 * Wire serialization for framework events.
 *
 * Mirror of Python `flops_agent/wire.py`.
 */
import * as _ev from "./entities/events.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventConstructor = new (...args: any[]) => unknown;

/** Canonical framework-event to wire-type table; clients branch on these values. */
export const WIRE_TYPES: Map<EventConstructor, string> = new Map<EventConstructor, string>([
  [_ev.TextDelta, "text_delta"],
  [_ev.ReasoningDelta, "reasoning_delta"],
  [_ev.ToolCallStarted, "tool_call_started"],
  [_ev.ToolCallArgsDelta, "tool_call_args_delta"],
  [_ev.ToolCallReady, "tool_call_ready"],
  [_ev.ToolExecuting, "tool_executing"],
  [_ev.ToolResultDelta, "tool_result_delta"],
  [_ev.ToolResult, "tool_result"],
  [_ev.StepCompleted, "step_completed"],
  [_ev.LoopFinished, "loop_finished"],
  [_ev.Suspended, "suspended"],
  [_ev.InteractionRequested, "interaction_requested"],
  [_ev.InteractionResolved, "interaction_resolved"],
  [_ev.Cancelled, "cancelled"],
  [_ev.Error, "error"],
  [_ev.LLMStreamRetrying, "llm_retrying"],
  [_ev.HistoryChanged, "history_changed"],
]);

function _jsonable(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  const t = typeof value;
  if (t === "boolean" || t === "number" || t === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => _jsonable(v));
  }
  if (t === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[String(k)] = _jsonable(v);
      }
      return out;
    }
    return String(value);
  }
  return String(value);
}

function _stringifyJson(wire: Record<string, unknown>, ensure_ascii: boolean): string {
  const raw = JSON.stringify(wire);
  if (!ensure_ascii) {
    return raw;
  }
  return raw.replace(/[\u007f-\uffff]/g, (ch) => {
    return "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
  });
}

export interface WireCodecOptions {
  ensure_ascii?: boolean;
  types?: ReadonlyMap<EventConstructor, string> | null;
}

export class WireCodec {
  ensure_ascii: boolean;
  types: ReadonlyMap<EventConstructor, string>;

  constructor(options: WireCodecOptions = {}) {
    this.ensure_ascii = options.ensure_ascii ?? false;
    this.types = options.types ?? WIRE_TYPES;
  }

  event_to_wire(event: unknown): Record<string, unknown> | null {
    if (typeof event === "string") {
      return null;
    }
    if (event instanceof _ev.ProductEvent) {
      const out: Record<string, unknown> = { type: event.kind };
      const payload = _jsonable(event.payload);
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        Object.assign(out, payload);
      }
      return out;
    }
    if (event === null || typeof event !== "object") {
      return null;
    }
    const ctor = (event as { constructor?: EventConstructor }).constructor;
    const wire_type = ctor ? this.types.get(ctor) : undefined;
    if (wire_type === undefined) {
      return null;
    }
    const out: Record<string, unknown> = { type: wire_type };
    if (event instanceof _ev.TextDelta) {
      out["text"] = event.text;
    } else if (event instanceof _ev.ReasoningDelta) {
      out["text"] = event.text;
      out["phase"] = event.phase;
    } else if (event instanceof _ev.ToolCallStarted) {
      out["index"] = event.index;
      out["name"] = event.name;
    } else if (event instanceof _ev.ToolCallArgsDelta) {
      out["index"] = event.index;
      out["args_delta"] = event.args_delta;
    } else if (event instanceof _ev.ToolCallReady) {
      out["index"] = event.index;
      out["name"] = event.name;
      out["arguments"] = event.arguments;
    } else if (event instanceof _ev.ToolExecuting) {
      out["index"] = event.index;
    } else if (event instanceof _ev.ToolResultDelta) {
      out["index"] = event.index;
      out["delta"] = _jsonable(event.delta);
    } else if (event instanceof _ev.ToolResult) {
      out["index"] = event.index;
      out["name"] = event.name;
      out["result"] = _jsonable(event.result);
      out["ok"] = event.ok;
    } else if (event instanceof _ev.StepCompleted) {
      out["step"] = event.step;
    } else if (event instanceof _ev.LoopFinished) {
      out["reason"] = event.reason;
      if (event.pending_input_count !== null && event.pending_input_count !== undefined) {
        out["pending_input_count"] = event.pending_input_count;
      }
      out["done"] = true;
    } else if (event instanceof _ev.InteractionRequested) {
      out["kind"] = event.kind;
      out["index"] = event.index;
      out["tool_name"] = event.tool_name;
      out["tool_call_id"] = event.tool_call_id;
      out["payload"] = _jsonable(event.payload);
    } else if (event instanceof _ev.InteractionResolved) {
      out["kind"] = event.kind;
      out["tool_name"] = event.tool_name;
      out["tool_call_id"] = event.tool_call_id;
      out["result"] = _jsonable(event.result);
    } else if (event instanceof _ev.Suspended) {
      out["marker"] = _jsonable(event.marker);
      out["done"] = true;
    } else if (event instanceof _ev.Cancelled) {
      out["done"] = true;
    } else if (event instanceof _ev.Error) {
      out["message"] = event.message;
    } else if (event instanceof _ev.LLMStreamRetrying) {
      out["attempt"] = event.attempt;
      out["max_attempts"] = event.max_attempts;
      out["backoff_s"] = event.backoff_s;
      out["partial_len"] = event.partial_len;
      out["exc_type"] = event.exc_type;
    } else if (event instanceof _ev.HistoryChanged) {
      out["revision"] = event.revision;
      out["message_count"] = event.message_count;
    }
    return out;
  }

  protected _dumps(wire: Record<string, unknown>, event: unknown): string {
    let ensure_ascii = this.ensure_ascii;
    if (event instanceof _ev.ProductEvent) {
      ensure_ascii = event.ensure_ascii;
    }
    return "data: " + _stringifyJson(wire, ensure_ascii) + "\n\n";
  }

  to_sse(event: unknown): string {
    if (typeof event === "string") {
      return event;
    }
    let wire = this.event_to_wire(event);
    if (wire === null) {
      wire = { type: "unknown_event", repr: String(event).slice(0, 200) };
    }
    return this._dumps(wire, event);
  }

  delivery_to_sse(delivery: unknown): string {
    const isDeliveryLike = delivery !== null && typeof delivery === "object" && "event" in delivery;
    const event = isDeliveryLike ? (delivery as { event: unknown }).event : delivery;
    const replayed = isDeliveryLike ? Boolean((delivery as { replayed?: unknown }).replayed) : false;
    if (typeof event === "string" || replayed) {
      return this.to_sse(event);
    }
    let wire = this.event_to_wire(event);
    if (wire === null) {
      wire = { type: "unknown_event", repr: String(event).slice(0, 200) };
    }
    const cursor = isDeliveryLike ? (delivery as { cursor?: unknown }).cursor : undefined;
    if (cursor !== null && cursor !== undefined) {
      wire["cursor"] = cursor;
    }
    return this._dumps(wire, event);
  }
}

export const DEFAULT_CODEC = new WireCodec();

export function event_to_wire(event: unknown): Record<string, unknown> | null {
  return DEFAULT_CODEC.event_to_wire(event);
}

export function to_sse(event: unknown, options?: { ensure_ascii?: boolean }): string {
  const ensure_ascii = options?.ensure_ascii ?? false;
  const codec = ensure_ascii ? new WireCodec({ ensure_ascii: true }) : DEFAULT_CODEC;
  return codec.to_sse(event);
}

export function delivery_to_sse(delivery: unknown, options?: { ensure_ascii?: boolean }): string {
  const ensure_ascii = options?.ensure_ascii ?? false;
  const codec = ensure_ascii ? new WireCodec({ ensure_ascii: true }) : DEFAULT_CODEC;
  return codec.delivery_to_sse(delivery);
}
