/**
 * Server-side dispatch hub for remote executor tool calls.
 *
 * Mirror of Python `flops_agent/executor/link.py`.
 */
import { AsyncQueue, TimeoutError } from "../engine/_async.js";
import * as P from "./protocol.js";

export type SendFn = (message: Record<string, unknown>) => Promise<unknown>;
export type StreamSink = (delta: Record<string, unknown>) => void;
export type Translate = (message: Record<string, unknown>) => Record<string, unknown> | null;

export interface DispatchLedger {
  seen(task_id: string): boolean;
  mark_seen(task_id: string): void;
  park(task_id: string, outcome: Record<string, unknown>): void;
  take_parked(task_id: string): Record<string, unknown> | null;
}

export class InMemoryDispatchLedger implements DispatchLedger {
  private _seen = new Set<string>();
  private _parked = new Map<string, Record<string, unknown>>();

  seen(task_id: string): boolean {
    return this._seen.has(task_id);
  }

  mark_seen(task_id: string): void {
    this._seen.add(task_id);
  }

  park(task_id: string, outcome: Record<string, unknown>): void {
    this._parked.set(task_id, { ...outcome });
  }

  take_parked(task_id: string): Record<string, unknown> | null {
    const val = this._parked.get(task_id);
    if (val === undefined) {
      return null;
    }
    this._parked.delete(task_id);
    return val;
  }
}

export function default_translate(message: Record<string, unknown>): Record<string, unknown> | null {
  const mtype = message["type"];
  if (mtype === P.STREAM_META) {
    const fields = message["set"];
    if (fields && typeof fields === "object" && !Array.isArray(fields) && Object.keys(fields).length > 0) {
      return { set: fields };
    }
    return null;
  }
  if (mtype === P.STREAM_CHUNK) {
    const delta: Record<string, unknown> = {};
    const chunk = message["chunk"];
    if (chunk !== null && chunk !== undefined && String(chunk)) {
      delta["stdout_append"] = String(chunk);
    }
    if (message["patches"] !== null && message["patches"] !== undefined) {
      delta["patches"] = message["patches"];
    }
    return Object.keys(delta).length > 0 ? delta : null;
  }
  return null;
}

export interface ExecutorDispatchOptions {
  task_id: string;
  message: Record<string, unknown>;
  send: SendFn | null;
  stream_sink?: StreamSink | null;
  timeout: number;
  resume?: boolean;
  translate?: Translate | null;
}

export class ExecutorLink {
  ledger: DispatchLedger;
  private _waiting = new Map<string, AsyncQueue<Record<string, unknown>>>();

  constructor(options?: { ledger?: DispatchLedger | null }) {
    this.ledger = options?.ledger ?? new InMemoryDispatchLedger();
  }

  handles(message_type: unknown): boolean {
    return typeof message_type === "string" && P.INBOUND_TYPES.has(message_type);
  }

  receive(message: Record<string, unknown>): Record<string, unknown> | null {
    const mtype = message["type"];
    if (!this.handles(mtype)) {
      return null;
    }
    const task_id = P.task_id_of(message);
    if (!task_id) {
      return null;
    }
    if (typeof mtype === "string" && P.TERMINAL_TYPES.has(mtype)) {
      if (!this._seen(task_id)) {
        this._mark_seen(task_id);
        const queue = this._waiting.get(task_id);
        if (queue !== undefined) {
          queue.put_nowait(message);
        } else {
          this._park(task_id, P.outcome_of(message));
        }
      }
      return P.result_ack(task_id);
    }
    const queue = this._waiting.get(task_id);
    if (queue !== undefined) {
      queue.put_nowait(message);
    }
    return null;
  }

  waiting(task_id: string): boolean {
    return this._waiting.has(task_id);
  }

  async dispatch(options: ExecutorDispatchOptions): Promise<unknown> {
    const {
      task_id,
      message,
      send,
      stream_sink = null,
      timeout,
      resume = false,
      translate = null,
    } = options;

    if (resume) {
      const parked = this._take_parked(task_id);
      if (parked !== null) {
        return P.outcome_to_tool_result(parked);
      }
    } else if (send === null) {
      throw new RangeError("dispatch without a transport: send is required unless resume=True");
    }

    const queue = new AsyncQueue<Record<string, unknown>>();
    this._waiting.set(task_id, queue);
    const to_delta = translate ?? default_translate;
    try {
      if (!resume && send !== null) {
        await send(message);
      }
      const deadline = Date.now() + timeout * 1000;
      while (true) {
        const remainingMs = Math.max(10, deadline - Date.now());
        let msg: Record<string, unknown>;
        try {
          msg = await queue.get({ timeoutMs: remainingMs });
        } catch (err) {
          if (err instanceof TimeoutError) {
            return { success: false, error: `Timeout (${timeout}s)` };
          }
          throw err;
        }
        const mtype = msg["type"];
        if (typeof mtype === "string" && P.TERMINAL_TYPES.has(mtype)) {
          return P.outcome_to_tool_result(P.outcome_of(msg));
        }
        if (stream_sink !== null) {
          const delta = to_delta(msg);
          if (delta) {
            stream_sink(delta);
          }
        }
      }
    } finally {
      this._waiting.delete(task_id);
    }
  }

  private _seen(task_id: string): boolean {
    try {
      return Boolean(this.ledger.seen(task_id));
    } catch (err) {
      console.warn(`dispatch ledger seen() failed task=${task_id} (treated as unseen)`, err);
      return false;
    }
  }

  private _mark_seen(task_id: string): void {
    try {
      this.ledger.mark_seen(task_id);
    } catch (err) {
      console.warn(`dispatch ledger mark_seen() failed task=${task_id}`, err);
    }
  }

  private _park(task_id: string, outcome: Record<string, unknown>): void {
    try {
      this.ledger.park(task_id, outcome);
    } catch (err) {
      console.warn(`dispatch ledger park() failed task=${task_id} (outcome lost)`, err);
    }
  }

  private _take_parked(task_id: string): Record<string, unknown> | null {
    try {
      return this.ledger.take_parked(task_id);
    } catch (err) {
      console.warn(`dispatch ledger take_parked() failed task=${task_id}`, err);
      return null;
    }
  }
}
