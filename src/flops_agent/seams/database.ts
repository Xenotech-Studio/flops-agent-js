/**
 * Database — session persistence protocol.
 *
 * Mirror of Python `flops_agent/seams/database.py`.
 */
import type { MessageDict, Session } from "../entities/session.js";

export interface DatabaseQueryOptions {
  owner_id?: string;
  keys?: Readonly<Record<string, unknown>> | null;
}

export interface LoadMessagesOptions extends DatabaseQueryOptions {
  start?: number;
  limit?: number | null;
}

export interface IterMessagesOptions extends DatabaseQueryOptions {
  batch_size?: number;
  start?: number;
  end?: number | null;
}

export interface OpenSessionMessagesOptions extends DatabaseQueryOptions {
  meta?: Readonly<Record<string, unknown>> | null;
}

export type MaybePromise<T> = T | Promise<T>;

export interface Database {
  load_meta(session_id: string, options?: DatabaseQueryOptions): MaybePromise<Record<string, unknown> | null>;
  load_messages(session_id: string, options?: LoadMessagesOptions): MaybePromise<MessageDict[]>;
  count_messages(session_id: string, options?: { owner_id?: string }): MaybePromise<number>;
  append_messages(session_id: string, messages: MessageDict[], options?: DatabaseQueryOptions): MaybePromise<void>;
  truncate_messages(session_id: string, options: { keep: number; owner_id?: string }): MaybePromise<void>;
  replace_message?(session_id: string, index: number, message: MessageDict, options?: DatabaseQueryOptions): MaybePromise<void>;
  patch_meta(session_id: string, fields: Record<string, unknown>, options?: DatabaseQueryOptions): MaybePromise<void>;
  create_session(session_id: string, options?: { owner_id?: string; meta?: Record<string, unknown> | null }): MaybePromise<void>;
  // Optional fast-path hooks supported by Runtime & sync_session
  open_session_messages?(session_id: string, options?: OpenSessionMessagesOptions): MaybePromise<MessageDict[]>;
  synchronize_session?(session: Session, options?: { keys?: Readonly<Record<string, unknown>> | null }): MaybePromise<number>;
}

export class InMemoryDatabase implements Database {
  private _meta = new Map<string, Record<string, unknown>>();
  private _messages = new Map<string, MessageDict[]>();

  load_meta(session_id: string, _options?: DatabaseQueryOptions): Record<string, unknown> | null {
    const meta = this._meta.get(session_id);
    return meta !== undefined ? { ...meta } : null;
  }

  load_messages(session_id: string, options?: LoadMessagesOptions): MessageDict[] {
    const msgs = this._messages.get(session_id) ?? [];
    const start = options?.start ?? 0;
    const end = options?.limit == null ? msgs.length : start + options.limit;
    return msgs.slice(start, end).map((m) => ({ ...m }));
  }

  count_messages(session_id: string, _options?: { owner_id?: string }): number {
    return (this._messages.get(session_id) ?? []).length;
  }

  load_tail(session_id: string, limit: number, _options?: DatabaseQueryOptions): MessageDict[] {
    if (limit <= 0) {
      return [];
    }
    const msgs = this._messages.get(session_id) ?? [];
    return msgs.slice(-limit).map((m) => ({ ...m }));
  }

  load_message(session_id: string, message_id: string, _options?: DatabaseQueryOptions): MessageDict | null {
    if (!message_id) {
      return null;
    }
    const msgs = this._messages.get(session_id) ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m["_msg_id"] === message_id || m["external_id"] === message_id) {
        return { ...m };
      }
    }
    return null;
  }

  *iter_messages(session_id: string, options?: IterMessagesOptions): Generator<MessageDict[]> {
    const step = Math.max(1, Math.trunc(options?.batch_size ?? 500));
    const msgs = this._messages.get(session_id) ?? [];
    const lo = Math.max(0, Math.trunc(options?.start ?? 0));
    const hi = options?.end == null ? msgs.length : Math.min(msgs.length, Math.trunc(options.end));
    for (let offset = lo; offset < hi; offset += step) {
      yield msgs.slice(offset, Math.min(offset + step, hi)).map((m) => ({ ...m }));
    }
  }

  open_session_messages(session_id: string, _options?: OpenSessionMessagesOptions): MessageDict[] {
    return (this._messages.get(session_id) ?? []).map((m) => ({ ...m }));
  }

  append_messages(session_id: string, messages: MessageDict[], _options?: DatabaseQueryOptions): void {
    let bucket = this._messages.get(session_id);
    if (!bucket) {
      bucket = [];
      this._messages.set(session_id, bucket);
    }
    for (const m of messages) {
      bucket.push({ ...m });
    }
  }

  truncate_messages(session_id: string, options: { keep: number; owner_id?: string }): void {
    const msgs = this._messages.get(session_id);
    if (msgs !== undefined) {
      msgs.splice(options.keep);
    }
  }

  replace_message(
    session_id: string,
    index: number,
    message: MessageDict,
    _options?: DatabaseQueryOptions,
  ): void {
    const msgs = this._messages.get(session_id);
    if (msgs !== undefined && index >= 0 && index < msgs.length) {
      msgs[index] = { ...message };
    }
  }

  patch_meta(session_id: string, fields: Record<string, unknown>, _options?: DatabaseQueryOptions): void {
    let meta = this._meta.get(session_id);
    if (!meta) {
      meta = {};
      this._meta.set(session_id, meta);
    }
    for (const [k, v] of Object.entries(fields)) {
      if (v === null) {
        delete meta[k];
      } else if (v !== undefined) {
        meta[k] = v;
      }
    }
  }

  create_session(
    session_id: string,
    options?: { owner_id?: string; meta?: Record<string, unknown> | null },
  ): void {
    if (!this._meta.has(session_id)) {
      this._meta.set(session_id, { ...(options?.meta ?? {}) });
    }
    if (!this._messages.has(session_id)) {
      this._messages.set(session_id, []);
    }
  }
}

function _requireSync<T>(value: MaybePromise<T>, op: string): T {
  if (value !== null && typeof value === "object" && typeof (value as PromiseLike<T>).then === "function") {
    throw new TypeError(`sync_session() requires a synchronous Database (${op} returned a Promise); use Runtime.persist_session_delta() instead`);
  }
  return value as T;
}

/**
 * Synchronize an in-memory session to `database`, writing only deltas.
 */
export function sync_session(
  database: Database,
  session: Session,
  options?: { keys?: Readonly<Record<string, unknown>> | null },
): number {
  const keys = options?.keys ?? null;
  if (typeof database.synchronize_session === "function") {
    return _requireSync(database.synchronize_session(session, { keys }), "synchronize_session");
  }
  const session_id = session.session_id;
  const owner = session.owner_id;
  const stored = _requireSync(database.count_messages(session_id, { owner_id: owner }), "count_messages");
  const current = session.messages.length;
  if (current > stored) {
    _requireSync(
      database.append_messages(session_id, session.messages.slice(stored), {
        owner_id: owner,
        keys,
      }),
      "append_messages",
    );
    return current - stored;
  }
  if (current < stored) {
    _requireSync(database.truncate_messages(session_id, { keep: current, owner_id: owner }), "truncate_messages");
    return current - stored;
  }
  if (current > 0 && typeof database.replace_message === "function") {
    _requireSync(
      database.replace_message(session_id, current - 1, session.messages[current - 1]!, {
        owner_id: owner,
        keys,
      }),
      "replace_message",
    );
  }
  return 0;
}
