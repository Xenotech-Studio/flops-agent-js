/**
 * Runner — the machine that drives a single run.
 *
 * Mirror of Python `flops_agent/engine/runner.py`.
 */
import crypto from "node:crypto";
import type { Agent } from "../entities/agent.js";
import {
  FinishStreamChunk,
  type JSONMapping,
  ProviderStreamChunk,
  type StreamChunk,
  TextStreamChunk,
  type ToolCall,
  ToolCallStreamChunk,
  ToolOutcome,
} from "../entities/contracts.js";
import * as _ev from "../entities/events.js";
import { Contributor, type Query } from "../entities/query.js";
import type { MessageDict, Session } from "../entities/session.js";
import { isSteerableInbox } from "../seams/inbox.js";
import { ToolContext } from "../tools/registry.js";
import { result_to_content, tool_call_from_dict, tool_call_to_openai } from "../tools/schema.js";
import { AsyncEvent, AsyncQueue, CancellableTask, CancelledError, sleep } from "./_async.js";
import { type Run, RunStatus } from "./execution.js";
import {
  Interaction,
  InteractionKind,
  InteractionRequest,
  StepPlan,
  ToolAction,
  ToolGate,
  UNSET,
} from "./interaction.js";
import type { Runtime } from "./runtime.js";
import { StreamAccumulator } from "./stream.js";

function _result_has_error(result: unknown): boolean {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  const err = (result as Record<string, unknown>)["error"];
  return err !== null && err !== undefined;
}

export const SILENT_REPLY_NUDGE_TEMPLATE =
  "Your previous step only produced internal reasoning and no visible reply — " +
  "the user can't see your reasoning, so it looked like you didn't respond at all. " +
  "Your reasoning at the time was:\n\n{reasoning}\n\n" +
  "Now write your final reply directly as content and send it to the user; " +
  "don't mention this reminder, and don't only produce reasoning again.";

export const SILENT_REPLY_REASONING_CUE = "Ok, now let me write the actual reply to the user.";
export const SILENT_REPLY_CONTENT_PREFIX = "Sure, ";

function _with_system(messages: ReadonlyArray<MessageDict>, text: string): MessageDict[] {
  if (messages.length > 0 && messages[0]!["role"] === "system") {
    const existing = String(messages[0]!["content"] ?? "");
    const merged = existing ? `${text}\n\n${existing}` : text;
    return [{ ...messages[0]!, content: merged }, ...messages.slice(1)];
  }
  return [{ role: "system", content: text }, ...messages];
}

function _msgId(): string {
  return `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export interface RunnerInitOptions {
  runtime: Runtime;
  session: Session;
  query: Query | null;
  run: Run;
}

export type RunnerConstructor = new (options: RunnerInitOptions) => Runner;

export class Runner {
  runtime: Runtime;
  session: Session;
  query: Query | null;
  run: Run;
  private _stop_waiter = new AsyncEvent();
  private _stop_listener_registered = false;
  private _steer_output_started = false;
  private _attempt_abandoned = false;
  private _drive_signal: AbortSignal | undefined;

  step: number = 0;
  assistant_text: string = "";
  reasoning_text: string = "";
  finish_reason: string | null = null;
  usage: JSONMapping | null = null;
  tool_calls: ToolCall[] = [];
  stream_acc: StreamAccumulator | null = null;
  in_dispatch: boolean = false;
  dispatch_committed_count: number = 0;
  private _cancel_settlement: CancellableTask<void> | null = null;
  private _pending_tool_result: [number, ToolCall, unknown] | null = null;
  resuming: Record<string, Record<string, unknown>> = {};
  suspend_marker: Record<string, unknown> | null = null;
  stopped_reason: string = "";
  reply_rescue: Record<string, unknown> | null = null;
  reply_rescue_attempts: number = 0;
  revision: number = 0;
  keys: Readonly<Record<string, unknown>> | null = null;
  context: unknown = null;

  constructor(options: RunnerInitOptions) {
    this.runtime = options.runtime;
    this.session = options.session;
    this.query = options.query;
    this.run = options.run;
  }

  get messages(): MessageDict[] {
    return this.session.messages;
  }

  async emit(event: unknown): Promise<void> {
    await this.run.emit(event);
  }

  private _checkCancelled(): void {
    if (this._drive_signal?.aborted) {
      throw new CancelledError();
    }
  }

  // ── Main loop ────────────────────────────────────────────────────────────

  async drive(signal?: AbortSignal): Promise<RunStatus> {
    this._drive_signal = signal;
    let status: RunStatus = RunStatus.DONE;
    let error: unknown = null;
    let error_message: string | null = null;
    let cancelled = false;
    try {
      try {
        this._checkCancelled();
        await this.accept_query();
        this._checkCancelled();
        await this.on_loop_start();
        this._checkCancelled();
        status = await this.loop();
      } catch (e) {
        if (e instanceof CancelledError) {
          cancelled = true;
          status = RunStatus.STOPPED;
          if (this.run.stop_requested) {
            while (true) {
              try {
                await this._settle_cancelled();
                break;
              } catch (inner) {
                if (inner instanceof CancelledError) {
                  if (this._cancel_settlement !== null && this._cancel_settlement.cancelled()) {
                    break;
                  }
                  continue;
                }
                throw inner;
              }
            }
          }
        } else {
          throw e;
        }
      }
    } catch (e) {
      console.error(`runner failed run=${this.run.id}`, e);
      status = RunStatus.FAILED;
      error = e;
      try {
        error_message = this.describe_error(e);
      } catch (descErr) {
        console.error(`describe_error failed run=${this.run.id}`, descErr);
        error_message = e instanceof Error ? e.message || e.name : String(e);
      }
      try {
        await this.emit(new _ev.Error(error_message, e));
      } catch (emitErr) {
        console.error(`emit Error failed run=${this.run.id}`, emitErr);
      }
    }
    try {
      await this.finalize(status);
    } catch (finErr) {
      console.error(`runner finalize failed run=${this.run.id}`, finErr);
    }
    await this.run.finish(status, { error, error_message, emit_error: false });
    if (cancelled) {
      await this._safe_on_run_end(status);
      throw new CancelledError();
    }
    await this.runtime.settle_session_markers_async(this.session, this.run.id, this.suspend_marker);
    await this._safe_on_run_end(status);
    return status;
  }

  private async _safe_on_run_end(status: RunStatus): Promise<void> {
    try {
      await this.on_run_end(status);
    } catch (err) {
      console.error(`on_run_end failed run=${this.run.id}`, err);
    }
  }

  async loop(): Promise<RunStatus> {
    while (true) {
      this._checkCancelled();
      if (this.run.stop_requested) {
        return await this._end_stopped();
      }
      const step_completed = await this.run_step();
      const ending = await this.ending_after_step(step_completed);
      if (ending !== null) {
        return ending;
      }
      this.step += 1;
    }
  }

  async ending_after_step(step_completed: boolean): Promise<RunStatus | null> {
    if (!step_completed) {
      return await this._end_stopped();
    }
    if (this.suspend_marker !== null) {
      return RunStatus.SUSPENDED;
    }
    if (this.stopped_reason) {
      await this.emit(new _ev.LoopFinished(this.stopped_reason));
      return RunStatus.DONE;
    }
    if (this.reply_rescue !== null && !this.reply_rescue["applied"]) {
      return null;
    }
    if (!(await this.should_continue())) {
      await this.on_loop_end();
      await this.emit(new _ev.LoopFinished("stop"));
      return RunStatus.DONE;
    }
    return null;
  }

  private async _settle_cancelled(): Promise<void> {
    if (this._cancel_settlement === null) {
      this._cancel_settlement = new CancellableTask<void>(() => this._publish_cancellation());
    }
    await this._cancel_settlement;
  }

  private async _publish_cancellation(): Promise<void> {
    await this.on_cancelled();
    await this.emit(new _ev.Cancelled());
  }

  private async _end_stopped(): Promise<RunStatus> {
    await this._settle_cancelled();
    return RunStatus.STOPPED;
  }

  async run_step(): Promise<boolean> {
    this.assistant_text = "";
    this.reasoning_text = "";
    this.tool_calls = [];
    this.finish_reason = null;
    this.stream_acc = null;
    this.in_dispatch = false;
    this.dispatch_committed_count = 0;
    this._pending_tool_result = null;

    const plan = await this.plan_step();
    if (plan.stop) {
      this.stopped_reason = plan.reason;
      return true;
    }
    if (plan.skip_llm) {
      this.tool_calls = [...(plan.tool_calls as ToolCall[])];
      if (this.tool_calls.length > 0) {
        this.in_dispatch = true;
        this.dispatch_committed_count = 0;
      }
    } else {
      if (!(await this.stream_llm())) {
        return false;
      }
      if (this.arm_reply_rescue()) {
        this.stream_acc = null;
        return true;
      }
      this.absorb_reply_rescue();
      const reply = await this.build_reply();
      if (reply !== null) {
        this.session.append(reply);
      }
      this.stream_acc = null;
      if (this.tool_calls.length > 0) {
        this.in_dispatch = true;
        this.dispatch_committed_count = 0;
      }
    }

    if (this.tool_calls.length > 0) {
      const prepared = await this.prepare_dispatch(this.tool_calls);
      if (prepared !== null) {
        this.tool_calls = [...prepared];
      }
      if (this.tool_calls.length === 0) {
        this.in_dispatch = false;
      } else {
        await this.before_dispatch();
        await Promise.resolve(this.record_dispatches());
      }
    }

    for (let index = 0; index < this.tool_calls.length; index++) {
      const call = this.tool_calls[index]!;
      await this.emit(new _ev.ToolCallReady(index, call.function.name, call.function.arguments));
    }
    for (let index = 0; index < this.tool_calls.length; index++) {
      const call = this.tool_calls[index]!;
      this._checkCancelled();
      if (this.run.stop_requested) {
        return false;
      }
      if (!(await this.handle_tool_call(index, call))) {
        this.in_dispatch = false;
        return true;
      }
    }
    this.in_dispatch = false;
    if (this.tool_calls.length > 0) {
      this.append_arrivals(await this.pending_step_input());
    }
    await this.on_step_end();
    if (this.tool_calls.length > 0) {
      await this.emit(new _ev.StepCompleted(this.step));
    }
    return true;
  }

  async stream_llm(): Promise<boolean> {
    if (!this._stop_listener_registered) {
      this._stop_waiter = new AsyncEvent();
      if (typeof this.run.on_stop === "function") {
        this.run.on_stop(() => this._stop_waiter.set());
      }
      this._stop_listener_registered = true;
    }
    let request = await this.build_request();
    const policy = this.runtime.llm_stream_retry;
    let attempt = 1;
    let failure_recovery_used = false;
    this._steer_output_started = false;

    while (true) {
      this._checkCancelled();
      this._attempt_abandoned = false;
      this.usage = null;
      this.finish_reason = null;
      const acc = new StreamAccumulator();
      this.stream_acc = acc;
      try {
        const result = await this._await_with_steer((signal) => this.consume_stream(request, acc, signal));
        if (result === null) {
          this.stream_acc = null;
          await this._accept_steer();
          if (this.run.stop_requested) {
            return false;
          }
          request = await this.build_request();
          continue;
        }
        if (!result || this.run.stop_requested) {
          return false;
        }
        await this.validate_stream_completion(acc);
        if (this.run.stop_requested) {
          return false;
        }
      } catch (e) {
        if (e instanceof CancelledError) {
          throw e;
        }
        if (this._attempt_abandoned) {
          this.stream_acc = null;
          throw e;
        }
        if (!failure_recovery_used) {
          const recovered = await this.recover_llm_failure(e, acc, attempt);
          if (recovered !== null) {
            failure_recovery_used = true;
            this.stream_acc = null;
            request = recovered;
            continue;
          }
        }
        if (policy === null || attempt >= policy.max_attempts || !policy.retriable(e)) {
          throw e;
        }
        const backoff = policy.backoffs[Math.min(attempt - 1, policy.backoffs.length - 1)] ?? 0.8;
        this.stream_acc = null;
        const excType =
          e !== null && typeof e === "object"
            ? ((e as { name?: string; constructor?: { name?: string } }).name ||
                (e as { constructor?: { name?: string } }).constructor?.name ||
                "Error")
            : typeof e;
        await this.emit(
          new _ev.LLMStreamRetrying({
            attempt,
            max_attempts: policy.max_attempts,
            backoff_s: backoff,
            partial_len: acc.text.length,
            exc_type: excType,
          }),
        );
        await this.on_llm_stream_retry(attempt, e, acc.text);
        attempt += 1;
        const delayResult = await this._await_with_steer((signal) => this._retry_delay(backoff, signal));
        if (delayResult === false) {
          return false;
        }
        if (delayResult === null) {
          await this._accept_steer();
          if (this.run.stop_requested) {
            return false;
          }
          request = await this.build_request();
        }
        continue;
      }
      this.assistant_text = acc.text;
      this.reasoning_text = acc.reasoning;
      this.tool_calls = acc.tool_calls();
      await this.on_stream_end();
      return true;
    }
  }

  async consume_stream(
    request: Record<string, unknown>,
    acc: StreamAccumulator,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) {
      throw new CancelledError();
    }
    if (this.run.stop_requested) {
      return false;
    }
    await this.before_llm_call();
    if (signal?.aborted) {
      throw new CancelledError();
    }
    if (this.run.stop_requested) {
      return false;
    }
    if (this.runtime.llm === null) {
      throw new Error("Runtime has no llm configured");
    }
    const reqWithSignal: Record<string, unknown> = { ...request };
    if (signal) {
      // Non-enumerable so JSON.stringify(request) in custom clients never emits `"signal": {}`,
      // while cooperative clients like OpenAIStreamClient can still read `request.signal`.
      Object.defineProperty(reqWithSignal, "signal", {
        value: signal,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    const acompletionPromise = Promise.resolve().then(() => this.runtime.llm!.acompletion(reqWithSignal));
    acompletionPromise.catch(() => {});
    let stream: AsyncIterable<StreamChunk>;
    if (signal) {
      let onOpenAbort: (() => void) | null = null;
      try {
        stream = await Promise.race([
          acompletionPromise,
          new Promise<never>((_, reject) => {
            if (signal.aborted) {
              reject(new CancelledError());
            } else {
              onOpenAbort = () => reject(new CancelledError());
              signal.addEventListener("abort", onOpenAbort, { once: true });
            }
          }),
        ]);
      } finally {
        if (onOpenAbort) {
          signal.removeEventListener("abort", onOpenAbort);
        }
      }
    } else {
      stream = await acompletionPromise;
    }
    const iterator = stream[Symbol.asyncIterator]();
    try {
      if (this._attempt_abandoned) {
        return false;
      }
      await this.on_stream_open();
      while (true) {
        if (signal?.aborted) {
          throw new CancelledError();
        }
        const nextPromise = iterator.next();
        nextPromise.catch(() => {});
        let step: IteratorResult<StreamChunk>;
        if (signal) {
          let onAbort: (() => void) | null = null;
          try {
            step = await Promise.race([
              nextPromise,
              new Promise<never>((_, reject) => {
                if (signal.aborted) {
                  reject(new CancelledError());
                } else {
                  onAbort = () => reject(new CancelledError());
                  signal.addEventListener("abort", onAbort, { once: true });
                }
              }),
            ]);
          } finally {
            if (onAbort) {
              signal.removeEventListener("abort", onAbort);
            }
          }
        } else {
          step = await nextPromise;
        }
        if (step.done) {
          break;
        }
        const chunk = step.value;
        if (this._attempt_abandoned) {
          return false;
        }
        if (this.closes_steer_window(chunk)) {
          this._steer_output_started = true;
        }
        await this.on_chunk(chunk);
        if (this.run.stop_requested) {
          return false;
        }
        for (const rawEvent of acc.feed(chunk)) {
          const event = await this.on_event(rawEvent);
          if (event !== null && event !== undefined) {
            await this.emit(event);
          }
        }
      }
      return true;
    } finally {
      if (typeof iterator.return === "function") {
        if (signal?.aborted) {
          // In JavaScript, calling iterator.return() on an async generator
          // suspended inside an un-aborted Promise waits until that Promise
          // settles. Trigger return() and race against a short grace window so
          // cooperative streams (e.g. OpenAIStreamClient) close immediately
          // while uncooperative generators cannot deadlock cancellation.
          const retPromise = Promise.resolve().then(() => iterator.return!());
          retPromise.catch(() => {});
          await Promise.race([retPromise, sleep(25)]);
        } else {
          await iterator.return();
        }
      }
    }
  }

  closes_steer_window(chunk: StreamChunk): boolean {
    if (chunk instanceof TextStreamChunk) {
      return Boolean(chunk.text);
    }
    if (chunk instanceof ToolCallStreamChunk) {
      return Boolean(chunk.id || chunk.name || chunk.arguments_delta);
    }
    if (chunk instanceof ProviderStreamChunk) {
      return chunk.commits_output;
    }
    return false;
  }

  private async _await_with_steer(
    operation: (signal: AbortSignal) => Promise<boolean>,
  ): Promise<boolean | null> {
    let on_drive_abort: (() => void) | null = null;
    const work = new CancellableTask<boolean>((signal) => {
      if (this._drive_signal) {
        if (this._drive_signal.aborted) {
          work.cancel();
        } else {
          on_drive_abort = () => work.cancel();
          this._drive_signal.addEventListener("abort", on_drive_abort, { once: true });
        }
      }
      return operation(signal);
    });
    const stop = new CancellableTask<void>((signal) => this._stop_waiter.wait(signal));
    const inbox = this.runtime.inbox;
    let steer: CancellableTask<void> | null =
      isSteerableInbox(inbox) && !this._steer_output_started
        ? new CancellableTask<void>((signal) => inbox.wait_for_steer(this.session, signal))
        : null;

    const tasks: Array<CancellableTask<unknown>> = steer ? [work, stop, steer] : [work, stop];
    try {
      while (true) {
        await Promise.race(
          tasks.map((t) =>
            Promise.resolve(t).then(
              () => undefined,
              () => undefined,
            ),
          ),
        );
        if (this._drive_signal?.aborted) {
          throw new CancelledError();
        }
        if (this.run.stop_requested) {
          this._attempt_abandoned = true;
          return false;
        }
        if (steer !== null && steer.done()) {
          try {
            steer.result();
            if (!this._steer_output_started) {
              this._attempt_abandoned = true;
              return null;
            }
          } catch (err) {
            if (!(err instanceof CancelledError)) {
              console.warn("inbox wakeup unavailable; using delivery boundaries", err);
            }
          }
          const idx = tasks.indexOf(steer);
          if (idx >= 0) {
            tasks.splice(idx, 1);
          }
          steer = null;
        }
        if (work.done()) {
          return work.result();
        }
      }
    } finally {
      if (this._drive_signal && on_drive_abort) {
        this._drive_signal.removeEventListener("abort", on_drive_abort);
      }
      const cancelled_work = !work.done();
      for (const task of tasks) {
        if (!task.done()) {
          task.cancel();
        }
      }
      await Promise.allSettled(tasks.map((t) => Promise.resolve(t)));
      if (
        cancelled_work &&
        this._attempt_abandoned &&
        !this.run.stop_requested &&
        !work.cancelled() &&
        work.exception() !== null
      ) {
        throw new Error("replaced LLM stream cleanup failed", { cause: work.exception() });
      }
    }
  }

  private async _retry_delay(delay: number, signal?: AbortSignal): Promise<boolean> {
    await sleep(delay * 1000, signal);
    return true;
  }

  private async _accept_steer(): Promise<void> {
    this.stream_acc = null;
    if (this.run.stop_requested) {
      return;
    }
    const arrived = await this.runtime.inbox.poll(this.session, "steer");
    this.append_arrivals([...(arrived || [])]);
    this.stream_acc = new StreamAccumulator();
    this.assistant_text = "";
    this.reasoning_text = "";
    this.tool_calls = [];
    this.usage = null;
    this.finish_reason = null;
    await this.on_llm_steer();
  }

  async on_llm_steer(): Promise<void> {
    await this.persist();
    await this.notify_history_changed();
  }

  async on_llm_stream_retry(_attempt: number, _exc: unknown, _partial_text: string): Promise<void> {
    return;
  }

  async recover_llm_failure(
    _exc: unknown,
    _acc: StreamAccumulator,
    _attempt: number,
  ): Promise<Record<string, unknown> | null> {
    return null;
  }

  async before_llm_call(): Promise<void> {
    return;
  }

  async on_stream_open(): Promise<void> {
    return;
  }

  async handle_tool_call(index: number, call: ToolCall): Promise<boolean> {
    const gate = await this.before_tool(call);
    if (gate.action === ToolAction.SUSPEND) {
      this.suspend_marker = { ...gate.marker };
      this.in_dispatch = false;
      await this.emit(new _ev.Suspended(gate.marker));
      return false;
    }
    let result: unknown;
    let outcome_ok: boolean;
    if (gate.action === ToolAction.DENY) {
      result = gate.result;
      outcome_ok = !_result_has_error(result);
    } else {
      const effective_call = gate.effective_call;
      call = effective_call != null ? (effective_call as ToolCall) : call;
      await this.emit(new _ev.ToolExecuting(index));
      await this.on_tool_executing(call, index);
      const outcome = await this._execute_streaming(call, index);
      result = outcome.value;
      outcome_ok = outcome.ok;

      if (result instanceof InteractionRequest) {
        result = await this.on_interaction_request(call, index, result);
      }
      if (result instanceof InteractionRequest) {
        return await this.suspend_for(call, index, result);
      }
      const interaction = await this.after_execute(call, result, index);
      if (interaction.kind === InteractionKind.SUSPEND) {
        this.suspend_marker = { ...interaction.marker };
        this.in_dispatch = false;
        const tcid = String(this.suspend_marker["tool_call_id"] || call.id || "");
        if (tcid) {
          this.session.truncate_tool_calls_after(tcid);
        }
        await this.emit(new _ev.Suspended(this.suspend_marker));
        return false;
      }
      if (interaction.kind === InteractionKind.WAIT) {
        result = await this._await_interaction(interaction, result);
      } else if (interaction.result !== UNSET) {
        result = interaction.result;
      }
    }

    result = await this.after_tool(call, result);

    this._pending_tool_result = [index, call, result];
    await this.commit_pending_tool_result();
    const ok = outcome_ok && !_result_has_error(result);
    await this.emit(new _ev.ToolResult(index, call.function.name, result, ok));
    await this.on_tool_result(call, result, index);
    return true;
  }

  async commit_pending_tool_result(): Promise<void> {
    const pending = this._pending_tool_result;
    if (pending === null) {
      return;
    }
    const [index, call, result] = pending;
    const message = await this.build_tool_message(call, result);
    if (message !== null) {
      this.session.append(message);
    }
    this.dispatch_committed_count = index + 1;
    this._pending_tool_result = null;
  }

  private async _execute_streaming(call: ToolCall, index: number): Promise<ToolOutcome> {
    const queue = new AsyncQueue<unknown>();
    const end = Symbol("end");

    const runPromise = (async (): Promise<ToolOutcome> => {
      try {
        const result = await this.execute_tool(call, {
          stream_sink: (delta: Record<string, unknown>) => queue.put_nowait(delta),
        });
        if (result instanceof ToolOutcome) {
          return result;
        }
        return new ToolOutcome(result, !_result_has_error(result));
      } finally {
        queue.put_nowait(end);
      }
    })();
    // Prevent Node unhandledRejection if cancellation unwinds queue.get()
    // before runPromise settles and the tool rejects asynchronously.
    runPromise.catch(() => {});

    while (true) {
      const delta = await queue.get({ signal: this._drive_signal ?? undefined });
      if (delta === end) {
        break;
      }
      await this.emit(new _ev.ToolResultDelta(index, delta as Record<string, unknown>));
    }
    try {
      return await runPromise;
    } catch (e) {
      console.error(`tool ${call.function.name} failed`, e);
      return new ToolOutcome({ error: e instanceof Error ? e.message : String(e) }, false);
    }
  }

  async on_interaction_request(
    _call: ToolCall,
    _index: number,
    req: InteractionRequest,
  ): Promise<unknown> {
    return req;
  }

  private async _await_interaction(interaction: Interaction, result: unknown): Promise<unknown> {
    let resolved = result;
    if (interaction.waiter === null) {
      return resolved;
    }
    const iterator = interaction.waiter[Symbol.asyncIterator]();
    const signal = this._drive_signal;
    try {
      while (true) {
        if (signal?.aborted) {
          throw new CancelledError();
        }
        const nextPromise = iterator.next();
        nextPromise.catch(() => {});
        let step: IteratorResult<readonly [unknown, unknown]>;
        if (signal) {
          let onAbort: (() => void) | null = null;
          try {
            step = await Promise.race([
              nextPromise,
              new Promise<never>((_, reject) => {
                if (signal.aborted) {
                  reject(new CancelledError());
                } else {
                  onAbort = () => reject(new CancelledError());
                  signal.addEventListener("abort", onAbort, { once: true });
                }
              }),
            ]);
          } finally {
            if (onAbort) {
              signal.removeEventListener("abort", onAbort);
            }
          }
        } else {
          step = await nextPromise;
        }
        if (step.done) {
          break;
        }
        const [event, value] = step.value;
        if (event !== null && event !== undefined) {
          await this.emit(event);
        }
        if (value !== UNSET) {
          resolved = value;
        }
      }
    } finally {
      if (typeof iterator.return === "function") {
        Promise.resolve().then(() => iterator.return!()).catch(() => {});
      }
    }
    return resolved;
  }

  // ── Override points ──────────────────────────────────────────────────────

  async plan_step(): Promise<StepPlan> {
    if (this.step === 0 && this.query !== null && this.query.by === Contributor.ANSWER) {
      if (!(await this.apply_answer())) {
        return StepPlan.finish("no_pending_interaction");
      }
    }
    const resumed = await Promise.resolve(this.resume_dispatch_plan());
    if (resumed !== null) {
      return resumed;
    }
    return StepPlan.call_llm();
  }

  resume_dispatch_plan(messages?: ReadonlyArray<MessageDict> | null): StepPlan | null | Promise<StepPlan | null> {
    if (this.step !== 0) {
      return null;
    }
    const store = this.runtime.run_store;
    if (store === null || typeof store.pending_dispatches !== "function") {
      return null;
    }
    const history = messages ?? this.messages;
    const tail = history.length > 0 ? history[history.length - 1] : null;
    if (!tail || typeof tail !== "object" || tail["role"] !== "assistant") {
      return null;
    }
    const raw_calls = tail["tool_calls"];
    if (!Array.isArray(raw_calls) || raw_calls.length === 0) {
      return null;
    }
    const finalize = (rawRecords: Record<string, Record<string, unknown>> | null | undefined): StepPlan | null => {
      const records = { ...(rawRecords || {}) };
      if (Object.keys(records).length === 0) {
        return null;
      }
      const calls: ToolCall[] = [];
      for (const tc of raw_calls) {
        if (tc && typeof tc === "object" && !Array.isArray(tc)) {
          calls.push(tool_call_from_dict(tc as Record<string, unknown>));
        }
      }
      if (calls.length === 0) {
        return null;
      }
      this.resuming = {};
      for (const c of calls) {
        const id = String(c.id ?? "");
        this.resuming[id] = { ...(records[id] ?? {}) };
      }
      return StepPlan.dispatch(calls);
    };
    try {
      const pending = store.pending_dispatches(this.run.id);
      if (pending && typeof (pending as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(pending).then(
          (res) => finalize(res as Record<string, Record<string, unknown>>),
          (err) => {
            console.warn(`pending_dispatches failed run=${this.run.id} (no resume)`, err);
            return null;
          },
        );
      }
      return finalize(pending as Record<string, Record<string, unknown>>);
    } catch (err) {
      console.warn(`pending_dispatches failed run=${this.run.id} (no resume)`, err);
      return null;
    }
  }

  async before_dispatch(): Promise<void> {
    if (Object.keys(this.resuming).length > 0) {
      return;
    }
    await this.persist();
  }

  record_dispatches(): void | Promise<void> {
    if (Object.keys(this.resuming).length > 0 || this.tool_calls.length === 0) {
      return;
    }
    const store = this.runtime.run_store;
    if (!store || typeof store.record_dispatch !== "function") {
      return;
    }
    const now = Date.now() / 1000;
    const pending: Array<Promise<unknown>> = [];
    for (const call of this.tool_calls) {
      const tcid = String(call.id ?? "");
      if (!tcid) {
        continue;
      }
      try {
        const res = store.record_dispatch(this.run.id, tcid, { tool_name: call.function.name, dispatched_at: now });
        if (res && typeof (res as PromiseLike<unknown>).then === "function") {
          pending.push(
            Promise.resolve(res).catch((err) => {
              console.warn(`record_dispatch failed run=${this.run.id} call=${tcid}`, err);
            }),
          );
        }
      } catch (err) {
        console.warn(`record_dispatch failed run=${this.run.id} call=${tcid}`, err);
      }
    }
    if (pending.length > 0) {
      return Promise.all(pending).then(() => undefined);
    }
  }

  settle_dispatches(): void | Promise<void> {
    const had_calls = this.tool_calls.length > 0;
    this.resuming = {};
    if (!had_calls) {
      return;
    }
    const store = this.runtime.run_store;
    if (!store || typeof store.clear_dispatches !== "function") {
      return;
    }
    try {
      const res = store.clear_dispatches(this.run.id);
      if (res && typeof (res as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(res).catch((err) => {
          console.warn(`clear_dispatches failed run=${this.run.id}`, err);
        });
      }
    } catch (err) {
      console.warn(`clear_dispatches failed run=${this.run.id}`, err);
    }
  }

  async prepare_dispatch(_tool_calls: ToolCall[]): Promise<ToolCall[] | null> {
    return null;
  }

  async validate_stream_completion(_acc: StreamAccumulator): Promise<void> {
    return;
  }

  async on_stream_end(): Promise<void> {
    return;
  }

  async suspend_for(call: ToolCall, index: number, req: InteractionRequest): Promise<boolean> {
    const tcid = String(call.id ?? "");
    const marker = this.interaction_marker(call, index, req);
    this.suspend_marker = marker;
    this.in_dispatch = false;
    if (tcid) {
      const cut_at = this.session.truncate_tool_calls_after(tcid);
      if (cut_at !== null) {
        await this.persist_message(cut_at);
      }
    }
    await this.runtime.mark_session_suspended_async(this.session, marker);
    await this.on_interaction_requested(req, call, index);
    await this.emit(
      new _ev.InteractionRequested({
        kind: req.kind,
        index,
        tool_name: call.function.name,
        tool_call_id: tcid,
        payload: { ...req.payload },
      }),
    );
    await this.emit(new _ev.Suspended(marker));
    return false;
  }

  interaction_marker(call: ToolCall, index: number, req: InteractionRequest): Record<string, unknown> {
    return {
      kind: req.kind,
      tool_call_id: String(call.id ?? ""),
      tool_name: call.function.name,
      index,
      payload: { ...req.payload },
      run_id: this.run.id,
      created_at: new Date().toISOString(),
    };
  }

  async on_interaction_requested(_req: InteractionRequest, _call: ToolCall, _index: number): Promise<void> {
    return;
  }

  async resolve_interaction(_pending: Record<string, unknown>, query: Query): Promise<unknown> {
    if (query.content === null || query.content === undefined) {
      return null;
    }
    if (typeof query.content === "string" && !query.content.trim()) {
      return null;
    }
    return { status: "answered", answers: query.content };
  }

  async apply_answer(): Promise<boolean> {
    const query = this.query;
    if (query === null || query.by !== Contributor.ANSWER) {
      return false;
    }
    const pending = this.session.pending_interaction;
    if (!pending) {
      return false;
    }
    const tcid = String(pending["tool_call_id"] ?? "");
    if (!tcid || this.session.has_tool_result(tcid)) {
      return false;
    }
    const result = await this.resolve_interaction(pending, query);
    if (result === null || result === undefined) {
      return false;
    }
    const tool_name = String(pending["tool_name"] ?? "");
    if (!this.session.has_tool_call(tcid)) {
      this.session.append({
        role: "assistant",
        content: null,
        tool_calls: [{ id: tcid, type: "function", function: { name: tool_name, arguments: "{}" } }],
      });
    }
    this.session.append({
      role: "tool",
      tool_call_id: tcid,
      content: typeof result === "string" ? result : JSON.stringify(result),
    });
    this.session.clear_pending_interaction();
    await this.runtime.clear_session_suspended_async(this.session.session_id, {
      owner_id: this.session.owner_id,
      reason: "answered",
    });
    await this.persist();
    await this.emit(
      new _ev.InteractionResolved({
        kind: String(pending["kind"] ?? ""),
        tool_name,
        tool_call_id: tcid,
        result,
      }),
    );
    return true;
  }

  async after_execute(_call: ToolCall, _result: unknown, _index: number): Promise<Interaction> {
    return Interaction.proceed();
  }

  async on_tool_executing(_call: ToolCall, _index: number): Promise<void> {
    return;
  }

  async on_tool_result(_call: ToolCall, _result: unknown, _index: number): Promise<void> {
    return;
  }

  async on_loop_start(): Promise<void> {
    return;
  }

  async on_loop_end(): Promise<void> {
    return;
  }

  async on_step_end(): Promise<void> {
    await this.persist();
    await this.notify_history_changed();
    await Promise.resolve(this.settle_dispatches());
  }

  async persist_message(index: number): Promise<void> {
    try {
      await this.runtime.replace_session_message(this.session, index, { keys: this.keys });
    } catch (err) {
      console.error(`persist_message failed session=${this.session.session_id} index=${index}`, err);
    }
  }

  async persist(): Promise<void> {
    try {
      await this.runtime.persist_session_delta(this.session, { keys: this.keys });
    } catch (err) {
      console.error(`persist failed session=${this.session.session_id}`, err);
    }
  }

  async notify_history_changed(): Promise<void> {
    this.revision += 1;
    await this.emit(new _ev.HistoryChanged(this.revision, { message_count: this.session.length }));
  }

  async pending_input(): Promise<MessageDict[]> {
    return [...((await this.runtime.inbox.poll(this.session, "turn")) || [])];
  }

  async pending_step_input(): Promise<MessageDict[]> {
    return [...((await this.runtime.inbox.poll(this.session, "step")) || [])];
  }

  append_arrivals(arrived: MessageDict[]): MessageDict[] {
    for (const message of arrived || []) {
      if (!(this.session.external_id_field in message)) {
        message[this.session.external_id_field] = _msgId();
      }
      this.session.append(message);
    }
    return arrived || [];
  }

  async on_cancelled(): Promise<void> {
    return;
  }

  async on_run_end(_status: RunStatus): Promise<void> {
    return;
  }

  describe_error(exc: unknown): string {
    if (exc instanceof Error) {
      return exc.message || exc.name;
    }
    return String(exc) || "Error";
  }

  async accept_query(): Promise<void> {
    if (this.query === null || this.query.is_empty) {
      return;
    }
    if (this.query.by === Contributor.ANSWER) {
      return;
    }
    this.session.append({ role: "user", content: this.query.content });
  }

  async project_messages(): Promise<MessageDict[]> {
    return Array.isArray(this.messages) ? this.messages : [...this.messages];
  }

  async build_request(): Promise<Record<string, unknown>> {
    const messages = await this.project_messages();
    const request: Record<string, unknown> = { messages, stream: true };
    const tools = this.visible_tools();
    if (tools.length > 0) {
      request["tools"] = tools;
    }
    if (this.runtime.model) {
      request["model"] = this.runtime.model;
    }
    Object.assign(request, this.runtime.completion_kwargs);
    const agent = this.agent;
    if (agent !== null) {
      const agent_soul = await agent.persona(this.session, { query: this.query });
      const agent_memory = await agent.recall(this.session, { query: this.query });
      const system = this.build_system_prompt(agent_soul, agent_memory);
      if (system.trim()) {
        request["messages"] = _with_system(messages, system);
      }
      if (agent.model) {
        request["model"] = agent.model;
      }
    }
    return this.apply_reply_rescue(request);
  }

  available_capabilities(): Set<string> {
    return new Set<string>();
  }

  visible_tools(): Array<Record<string, unknown>> {
    const domains = ["/tools", ...this.session.effective_packages];
    return this.runtime.registry.visible_tools(domains, this.available_capabilities());
  }

  build_system_prompt(agent_soul: string, agent_memory: string): string {
    const system_prompt: string[] = [];
    if (agent_soul.trim()) {
      system_prompt.push(agent_soul.trim());
    }
    if (agent_memory.trim()) {
      system_prompt.push(agent_memory.trim());
    }
    return system_prompt.join("\n\n");
  }

  async on_chunk(chunk: StreamChunk): Promise<void> {
    if (chunk instanceof FinishStreamChunk) {
      if (chunk.usage !== null) {
        this.usage = chunk.usage;
      }
      if (chunk.reason !== null) {
        this.finish_reason = chunk.reason;
      }
    }
  }

  async on_event(event: unknown): Promise<unknown> {
    return event;
  }

  async build_reply(): Promise<MessageDict | null> {
    if (!this.assistant_text && !this.reasoning_text && this.tool_calls.length === 0) {
      return null;
    }
    if (this.session.ends_with_open_reply && this.tool_calls.length === 0) {
      const tail = this.session.last;
      if (tail === null) {
        return null;
      }
      tail["content"] = String(tail["content"] ?? "") + (this.assistant_text || "");
      if (this.reasoning_text) {
        tail["reasoning_content"] = this.reasoning_text;
      }
      return null;
    }
    const message: MessageDict = { role: "assistant", content: this.assistant_text || "" };
    if (this.reasoning_text) {
      message["reasoning_content"] = this.reasoning_text;
    }
    if (this.tool_calls.length > 0) {
      message["tool_calls"] = this.tool_calls.map((tc) => tool_call_to_openai(tc));
    }
    if (!(this.session.external_id_field in message)) {
      message[this.session.external_id_field] = _msgId();
    }
    return message;
  }

  // ── Silent-reply rescue ──────────────────────────────────────────────────

  reply_rescue_plan(): Record<string, unknown> | null {
    return this.runtime.reply_rescue_plan;
  }

  arm_reply_rescue(): boolean {
    if (!this.runtime.rescue_silent_reply) {
      return false;
    }
    if (this.reply_rescue_attempts >= this.runtime.silent_reply_max_rescues) {
      return false;
    }
    if (this.tool_calls.length > 0 || (this.assistant_text || "").trim().length > 0) {
      return false;
    }
    if (!(this.reasoning_text || "").trim()) {
      return false;
    }
    const plan = { ...(this.reply_rescue_plan() ?? {}) };
    this.reply_rescue_attempts += 1;
    const mode = String(plan["mode"] || "system_nudge");
    const defaultDropTools = mode === "content_prefill" || mode === "reasoning_prefill";
    this.reply_rescue = {
      reasoning: this.reasoning_text,
      mode,
      drop_tools: Boolean("drop_tools" in plan ? plan["drop_tools"] : defaultDropTools),
      flag: { ...((plan["flag"] as Record<string, unknown>) || {}) },
      prefix_text: String(plan["prefix_text"] || SILENT_REPLY_CONTENT_PREFIX),
      cue: String(plan["cue"] || SILENT_REPLY_REASONING_CUE),
      overrides: { ...((plan["overrides"] as Record<string, unknown>) || {}) },
      applied: false,
    };
    return true;
  }

  apply_reply_rescue(request: Record<string, unknown>): Record<string, unknown> {
    const rescue = this.reply_rescue;
    if (rescue === null) {
      return request;
    }
    rescue["applied"] = true;
    const messages = Array.isArray(request["messages"]) ? [...(request["messages"] as MessageDict[])] : [];
    const mode = String(rescue["mode"]);
    const reasoning = String(rescue["reasoning"] ?? "").replace(/\s+$/, "");
    const flag = (rescue["flag"] as Record<string, unknown>) || {};
    if (mode === "reasoning_prefill") {
      messages.push({
        role: "assistant",
        content: "",
        reasoning_content: `${reasoning}\n\n${String(rescue["cue"])}`,
        ...flag,
      });
    } else if (mode === "content_prefill") {
      messages.push({
        role: "assistant",
        content: String(rescue["prefix_text"]),
        ...flag,
      });
    } else {
      messages.push({
        role: "system",
        content: SILENT_REPLY_NUDGE_TEMPLATE.replace("{reasoning}", () => reasoning),
      });
    }
    const nextReq: Record<string, unknown> = { ...request, messages };
    if (rescue["drop_tools"]) {
      delete nextReq["tools"];
    }
    const overrides = rescue["overrides"] as Record<string, unknown>;
    if (overrides && Object.keys(overrides).length > 0) {
      Object.assign(nextReq, overrides);
    }
    return nextReq;
  }

  absorb_reply_rescue(): void {
    const rescue = this.reply_rescue;
    this.reply_rescue = null;
    if (rescue === null || !rescue["applied"]) {
      return;
    }
    if (rescue["mode"] === "content_prefill" && (this.assistant_text || "").trim().length > 0) {
      this.assistant_text = String(rescue["prefix_text"]) + this.assistant_text;
    }
    const new_reasoning = (this.reasoning_text || "").trim() ? this.reasoning_text : "";
    if (new_reasoning && this.tool_calls.length === 0 && !(this.assistant_text || "").trim()) {
      this.assistant_text = new_reasoning.trim();
      this.reasoning_text = String(rescue["reasoning"] ?? "").replace(/\s+$/, "");
      return;
    }
    const parts: string[] = [String(rescue["reasoning"] ?? "").replace(/\s+$/, "")];
    if (rescue["mode"] === "reasoning_prefill") {
      parts.push(String(rescue["cue"]));
    }
    if (new_reasoning) {
      parts.push(new_reasoning);
    }
    this.reasoning_text = parts.join("\n\n");
  }

  async before_tool(_call: ToolCall): Promise<ToolGate> {
    return ToolGate.proceed();
  }

  async execute_tool(
    call: ToolCall,
    options?: { stream_sink?: ((delta: Record<string, unknown>) => void) | null },
  ): Promise<unknown> {
    return await this.runtime.executor.execute(call, this.tool_context(call, options?.stream_sink ?? null));
  }

  tool_context(
    call: ToolCall,
    stream_sink: ((delta: Record<string, unknown>) => void) | null = null,
  ): ToolContext {
    const tcid = call.id || null;
    return new ToolContext({
      user_id: this.session.owner_id,
      session_id: this.session.session_id,
      function_name: call.function.name,
      tool_domains: ["/tools", ...this.session.effective_packages],
      stream_sink,
      registry: this.runtime.registry,
      session: this.session,
      runtime: this.runtime,
      run_id: this.run.id,
      tool_call_id: tcid,
      resume_of: tcid && Object.prototype.hasOwnProperty.call(this.resuming, tcid) ? this.resuming[tcid] : null,
    });
  }

  async after_tool(_call: ToolCall, result: unknown): Promise<unknown> {
    return result;
  }

  async build_tool_message(call: ToolCall, result: unknown): Promise<MessageDict | null> {
    return {
      role: "tool",
      tool_call_id: call.id,
      content: result_to_content(result),
      [this.session.external_id_field]: _msgId(),
    };
  }

  async should_continue(): Promise<boolean> {
    if (this.tool_calls.length > 0) {
      return true;
    }
    const arrived = await this.pending_input();
    if (arrived.length === 0) {
      return false;
    }
    this.append_arrivals(arrived);
    await this.persist();
    await this.notify_history_changed();
    return true;
  }

  get agent(): Agent | null {
    const sessionAgent = (this.session as { agent?: Agent | null }).agent ?? null;
    return sessionAgent ?? this.runtime.agent;
  }

  async finalize(status: RunStatus): Promise<void> {
    await this.persist();
    const agent = this.agent;
    if (agent !== null && status === RunStatus.DONE) {
      agent.schedule_remember(this.session);
    }
  }

  toString(): string {
    return `<${this.constructor.name} run=${this.run.id} step=${this.step}>`;
  }
}
