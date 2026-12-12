/**
 * Inbox — delivery of input that arrives outside the current turn.
 *
 * Mirror of Python `flops_agent/seams/inbox.py`.
 */
import { AsyncEvent } from "../engine/_async.js";
import type { MessageDict } from "../entities/session.js";

export interface Inbox {
  poll(session: unknown, boundary: string): Promise<MessageDict[]>;
  push?(session_id: string, message: MessageDict, options?: { deliver?: string }): void;
}

export interface SteerableInbox extends Inbox {
  wait_for_steer(session: unknown, signal?: AbortSignal): Promise<void>;
}

export function isSteerableInbox(inbox: unknown): inbox is SteerableInbox {
  return (
    inbox !== null &&
    typeof inbox === "object" &&
    typeof (inbox as SteerableInbox).poll === "function" &&
    typeof (inbox as SteerableInbox).wait_for_steer === "function"
  );
}

function _sessionKey(session: unknown): string {
  if (session !== null && typeof session === "object" && "session_id" in session) {
    return String((session as { session_id: unknown }).session_id);
  }
  return String(session);
}

export class MemoryInbox implements SteerableInbox {
  private _queues = new Map<string, { step: MessageDict[]; turn: MessageDict[] }>();
  private _waiters = new Map<string, AsyncEvent>();

  private _bucket(key: string): { step: MessageDict[]; turn: MessageDict[] } {
    let q = this._queues.get(key);
    if (!q) {
      q = { step: [], turn: [] };
      this._queues.set(key, q);
    }
    return q;
  }

  push(session_id: string, message: MessageDict, options?: { deliver?: string }): void {
    const deliver = options?.deliver ?? "turn";
    if (deliver !== "turn" && deliver !== "step") {
      throw new RangeError(`deliver must be "turn" or "step", got ${JSON.stringify(deliver)}`);
    }
    const key = String(session_id);
    this._bucket(key)[deliver].push({ ...message });
    if (deliver === "step") {
      const waiter = this._waiters.get(key);
      if (waiter) {
        waiter.set();
      }
    }
  }

  async wait_for_steer(session: unknown, signal?: AbortSignal): Promise<void> {
    const key = _sessionKey(session);
    const ready = new AsyncEvent();
    this._waiters.set(key, ready);
    try {
      const q = this._bucket(key);
      if (q.step.length === 0) {
        await ready.wait(signal);
      }
    } finally {
      if (this._waiters.get(key) === ready) {
        this._waiters.delete(key);
      }
    }
  }

  async poll(session: unknown, boundary: string): Promise<MessageDict[]> {
    const q = this._queues.get(_sessionKey(session));
    if (!q) {
      return [];
    }
    const out: MessageDict[] = [];
    out.push(...q.step);
    q.step = [];
    if (boundary === "turn") {
      out.push(...q.turn);
      q.turn = [];
    }
    return out;
  }
}
