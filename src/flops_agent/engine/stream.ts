/**
 * Accumulate provider-neutral stream chunks into events and step state.
 *
 * Mirror of Python `flops_agent/engine/stream.py`.
 */
import * as _ev from "../entities/events.js";
import {
  FinishStreamChunk,
  ProviderStreamChunk,
  ReasoningStreamChunk,
  type StreamChunk,
  TextStreamChunk,
  ToolCall,
  ToolCallStreamChunk,
  ToolFunction,
} from "../entities/contracts.js";

export class StreamAccumulator {
  text: string = "";
  reasoning: string = "";
  private _tc = new Map<number, ToolCall>();
  private _named = new Set<number>();

  *feed(chunk: StreamChunk): Generator<_ev.AgentEvent> {
    if (chunk instanceof TextStreamChunk) {
      this.text += chunk.text;
      yield new _ev.TextDelta(chunk.text);
      return;
    }
    if (chunk instanceof ReasoningStreamChunk) {
      this.reasoning += chunk.text;
      yield new _ev.ReasoningDelta(chunk.text, "delta");
      return;
    }
    if (chunk instanceof ToolCallStreamChunk) {
      yield* this._feed_tool_call(chunk);
      return;
    }
    if (chunk instanceof ProviderStreamChunk) {
      return;
    }
    if (!(chunk instanceof FinishStreamChunk)) {
      const gotType =
        chunk !== null && typeof chunk === "object"
          ? ((chunk as { constructor?: { name?: string } }).constructor?.name ?? "Object")
          : typeof chunk;
      throw new TypeError(
        "LLMStreamClient.acompletion must yield StreamChunk values " +
          "(TextStreamChunk / ReasoningStreamChunk / ToolCallStreamChunk / " +
          `FinishStreamChunk); got ${gotType}. ` +
          "Provider wire formats are translated inside the client -- see " +
          "flops_agent.providers.openai.OpenAIStreamClient.",
      );
    }
  }

  private *_feed_tool_call(chunk: ToolCallStreamChunk): Generator<_ev.AgentEvent> {
    let slot = this._tc.get(chunk.index);
    if (!slot) {
      slot = new ToolCall({ function: new ToolFunction("", "") });
      this._tc.set(chunk.index, slot);
    }
    if (chunk.id) {
      slot.id = chunk.id;
    }
    if (chunk.name) {
      slot.function.name += chunk.name;
      if (!this._named.has(chunk.index)) {
        this._named.add(chunk.index);
        yield new _ev.ToolCallStarted(chunk.index, slot.function.name);
      }
    }
    if (chunk.arguments_delta) {
      slot.function.arguments += chunk.arguments_delta;
      yield new _ev.ToolCallArgsDelta(chunk.index, chunk.arguments_delta);
    }
  }

  tool_calls(): ToolCall[] {
    return Array.from(this._tc.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, slot]) => slot);
  }
}
