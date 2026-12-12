/**
 * Run — one round of execution.
 *
 * Mirror of Python `flops_agent/engine/execution.py`.
 */
import * as _ev from "../entities/events.js";
import { InMemoryRunStore, type RunStore } from "../seams/run_store.js";
import { AsyncEvent, AsyncLock, AsyncQueue, type CancellableTask } from "./_async.js";

export enum RunStatus {
  RUNNING = "running",
  DONE = "done",
  STOPPED = "stopped",
  FAILED = "failed",
  SUSPENDED = "suspended",
}

export class Delivery {
  readonly event: unknown;
  readonly cursor: number;
  readonly replayed: boolean;

  constructor(
    eventOrOptions: unknown | { event: unknown; cursor: number; replayed?: boolean },
    cursor?: number,
    replayed: boolean = false,
  ) {
    if (
      cursor === undefined &&
      eventOrOptions !== null &&
      typeof eventOrOptions === "object" &&
      "event" in eventOrOptions &&
      "cursor" in eventOrOptions
    ) {
      const opts = eventOrOptions as { event: unknown; cursor: number; replayed?: boolean };
      this.event = opts.event;
      this.cursor = opts.cursor;
      this.replayed = opts.replayed ?? false;
    } else {
      this.event = eventOrOptions;
      this.cursor = cursor ?? 0;
      this.replayed = replayed;
    }
    Object.freeze(this);
  }
}

export class LogWrite {
  readonly event: unknown;
  readonly replaces_open_slot: boolean;

  constructor(event: unknown, replaces_open_slot: boolean = false) {
    this.event = event;
    this.replaces_open_slot = replaces_open_slot;
    Object.freeze(this);
  }
}

function _as_log_write(part: unknown): LogWrite {
  return part instanceof LogWrite ? part : new LogWrite(part);
}

export interface Coalescer {
  feed(event: unknown): unknown[];
  flush(): unknown[];
}

export class PassthroughCoalescer implements Coalescer {
  feed(event: unknown): unknown[] {
    return [event];
  }

  flush(): unknown[] {
    return [];
  }
}

export interface RunOptions {
  session_id?: string;
  owner_id?: string;
  coalescer?: Coalescer | null;
  store?: RunStore | null;
}

export interface RunFinishOptions {
  error?: unknown;
  error_message?: string | null;
  emit_error?: boolean;
}

export class Run implements AsyncIterable<Delivery> {
  task: CancellableTask<void> | null = null;
  readonly id: string;
  readonly session_id: string;
  readonly owner_id: string;
  private _coalescer: Coalescer;
  private _log: unknown[] = [];
  private _subscribers = new Set<AsyncQueue<Delivery | null>>();
  private _status: RunStatus = RunStatus.RUNNING;
  private _error: unknown = null;
  private _stop_requested = false;
  private _stop_listeners: Array<() => unknown> = [];
  private _lock = new AsyncLock();
  private _finished = new AsyncEvent();
  readonly created_at: number;
  finished_at: number | null = null;
  interrupted = false;
  private _open_slot: number | null = null;
  private _inplace_ok = true;
  private _store: RunStore | null;
  private _store_ready = new AsyncEvent();
  private _store_init_lock = new AsyncLock();
  private _store_write_lock = new AsyncLock();

  constructor(run_id: string, options: RunOptions = {}) {
    this.id = run_id;
    this.session_id = options.session_id ?? "";
    this.owner_id = options.owner_id ?? "";
    this._coalescer = options.coalescer ?? new PassthroughCoalescer();
    this.created_at = Date.now() / 1000;
    this._store = options.store ?? null;

    if (this._store === null) {
      this._store_ready.set();
    } else if (this._store.constructor === InMemoryRunStore) {
      this._initialize_in_memory_store(this._store as InMemoryRunStore);
      this._store_ready.set();
    }
  }

  private _initialize_in_memory_store(store: InMemoryRunStore): void {
    try {
      store.create_run(this.id, this.owner_id, this.session_id);
    } catch (err) {
      console.error(`run store create_run failed run=${this.id}`, err);
    }
    if (typeof store.replace_chunk !== "function") {
      this._inplace_ok = false;
    }
    this._seed_log_from_in_memory_store(store);
  }

  private _seed_log_from_in_memory_store(store: InMemoryRunStore): void {
    let n: number;
    let seeded: unknown[];
    try {
      n = Math.trunc(store.buffer_len(this.id) || 0);
      if (n <= 0) {
        return;
      }
      seeded = [...(store.buffer_range(this.id, 0) || [])];
    } catch (err) {
      console.error(`run store seed log failed run=${this.id}`, err);
      this._inplace_ok = false;
      return;
    }
    if (seeded.length !== n) {
      this._inplace_ok = false;
      return;
    }
    this._log = seeded;
  }

  async initialize_store(): Promise<void> {
    if (this._store_ready.is_set()) {
      return;
    }
    await this._store_init_lock.run(async () => {
      if (this._store_ready.is_set()) {
        return;
      }
      const store = this._store;
      if (store === null) {
        this._store_ready.set();
        return;
      }
      try {
        await Promise.resolve(store.create_run(this.id, this.owner_id, this.session_id));
      } catch (err) {
        console.error(`run store create_run failed run=${this.id}`, err);
      }
      if (typeof store.replace_chunk !== "function") {
        this._inplace_ok = false;
      }
      await this._seed_log_from_store();
      this._store_ready.set();
    });
  }

  private async _seed_log_from_store(): Promise<void> {
    const store = this._store;
    if (!store || typeof store.buffer_range !== "function" || typeof store.buffer_len !== "function") {
      return;
    }
    let n: number;
    let seeded: unknown[];
    try {
      n = Math.trunc((await Promise.resolve(store.buffer_len(this.id))) || 0);
      if (n <= 0) {
        return;
      }
      seeded = [...((await Promise.resolve(store.buffer_range(this.id, 0))) || [])];
    } catch (err) {
      console.error(`run store seed log failed run=${this.id}`, err);
      this._inplace_ok = false;
      return;
    }
    if (seeded.length !== n) {
      this._inplace_ok = false;
      return;
    }
    this._log = seeded;
  }

  get status(): RunStatus {
    return this._status;
  }

  get done(): boolean {
    return this._status !== RunStatus.RUNNING;
  }

  get error(): unknown {
    return this._error;
  }

  get cursor(): number {
    return this._log.length;
  }

  get stop_requested(): boolean {
    return this._stop_requested;
  }

  get subscriber_count(): number {
    return this._subscribers.size;
  }

  async emit(event: unknown): Promise<void> {
    await this.initialize_store();
    const parts = this._coalescer.feed(event);
    let appended: unknown[] = [];
    let replaced: Array<[number, unknown]> = [];
    let cursor = 0;
    let targets: Array<AsyncQueue<Delivery | null>> = [];
    await this._lock.run(() => {
      [appended, replaced] = this._apply_to_log(parts);
      cursor = this._live_cursor();
      targets = Array.from(this._subscribers);
    });
    await this._persist_parts(appended, replaced);
    const delivery = new Delivery(event, cursor, false);
    for (const q of targets) {
      try {
        q.put_nowait(delivery);
      } catch {
        // Subscriber queue abandoned
      }
    }
  }

  private _apply_to_log(parts: unknown[]): [unknown[], Array<[number, unknown]>] {
    const appended: unknown[] = [];
    const replaced: Array<[number, unknown]> = [];
    for (const raw of parts || []) {
      const w = _as_log_write(raw);
      if (w.replaces_open_slot && this._inplace_ok && this._open_slot !== null) {
        this._log[this._open_slot] = w.event;
        replaced.push([this._open_slot, w.event]);
        continue;
      }
      this._log.push(w.event);
      appended.push(w.event);
      this._open_slot = w.replaces_open_slot && this._inplace_ok ? this._log.length - 1 : null;
    }
    return [appended, replaced];
  }

  private _live_cursor(): number {
    if (this._open_slot !== null) {
      return this._open_slot;
    }
    return this._log.length;
  }

  private async _persist_parts(
    appended: unknown[],
    replaced?: Array<[number, unknown]> | null,
  ): Promise<void> {
    const store = this._store;
    if (store === null) {
      return;
    }
    await this._store_write_lock.run(async () => {
      if (replaced && replaced.length > 0) {
        const replacer = typeof store.replace_chunk === "function" ? store.replace_chunk.bind(store) : null;
        for (const [idx, ev] of replaced) {
          try {
            if (!replacer) {
              throw new Error("store has no replace_chunk");
            }
            const ok = await Promise.resolve(replacer(this.id, idx, ev));
            if (!ok) {
              throw new Error("replace_chunk rejected");
            }
          } catch (exc) {
            this._inplace_ok = false;
            console.warn(
              `run store replace_chunk failed run=${this.id} idx=${idx} (${exc}); in-place disabled for this run`,
            );
          }
        }
      }
      if (!appended || appended.length === 0) {
        return;
      }
      try {
        await Promise.resolve(store.append_chunks(this.id, appended));
      } catch (err) {
        console.error(`run store append_chunks failed run=${this.id}`, err);
      }
    });
  }

  async finish(status: RunStatus = RunStatus.DONE, options: RunFinishOptions = {}): Promise<void> {
    const { error = null, error_message = null, emit_error = true } = options;
    await this.initialize_store();
    if (emit_error && status === RunStatus.FAILED && error != null && !this.done) {
      const fallbackMsg =
        error instanceof Error ? error.message || error.name : String(error);
      await this.emit(new _ev.Error(error_message || fallbackMsg, error));
    }
    const flush_parts = this._coalescer.flush();
    let appended: unknown[] = [];
    let replaced: Array<[number, unknown]> = [];
    let buf_len = 0;
    let targets: Array<AsyncQueue<Delivery | null>> = [];
    let alreadyDone = false;
    await this._lock.run(() => {
      if (this.done) {
        alreadyDone = true;
        return;
      }
      [appended, replaced] = this._apply_to_log(flush_parts);
      buf_len = this._log.length;
      this._status = status;
      this._error = error;
      targets = Array.from(this._subscribers);
      this._subscribers.clear();
    });
    if (alreadyDone) {
      return;
    }
    this.finished_at = Date.now() / 1000;
    await this._persist_parts(appended, replaced);
    if (this._store !== null) {
      const store = this._store;
      await this._store_write_lock.run(async () => {
        try {
          if (this.interrupted && !this.stop_requested) {
            await Promise.resolve(store.mark_interrupted(this.id));
          } else {
            await Promise.resolve(store.mark_finished(this.id, String(status)));
          }
        } catch (err) {
          console.error(`run store mark_finished/interrupted failed run=${this.id}`, err);
        }
      });
    }
    for (const extra of this._pre_sentinel_deliveries(flush_parts, buf_len)) {
      for (const q of targets) {
        try {
          q.put_nowait(extra);
        } catch {
          // ignore
        }
      }
    }
    for (const q of targets) {
      try {
        q.put_nowait(null);
      } catch {
        // ignore
      }
    }
    this._finished.set();
  }

  protected _pre_sentinel_deliveries(_flush_parts: unknown[], _buf_len: number): Delivery[] {
    return [];
  }

  async interrupt_for_shutdown(): Promise<void> {
    let targets: Array<AsyncQueue<Delivery | null>> = [];
    let alreadyDone = false;
    await this._lock.run(() => {
      if (this.done) {
        alreadyDone = true;
        return;
      }
      this.interrupted = true;
      targets = Array.from(this._subscribers);
    });
    if (alreadyDone) {
      return;
    }
    for (const q of targets) {
      try {
        q.put_nowait(null);
      } catch {
        // ignore
      }
    }
    const store = this._store;
    if (store !== null) {
      await this.initialize_store();
      await this._store_write_lock.run(async () => {
        if (this.done) {
          return;
        }
        try {
          await Promise.resolve(store.mark_interrupted(this.id));
        } catch (err) {
          console.error(`run store mark_interrupted failed run=${this.id}`, err);
        }
      });
    }
  }

  async *subscribe(from_cursor: number = 0): AsyncIterableIterator<Delivery> {
    await this.initialize_store();
    const idx = Math.max(0, Math.trunc(from_cursor || 0));
    let backlog: unknown[] = [];
    let q: AsyncQueue<Delivery | null> | null = null;
    await this._lock.run(() => {
      backlog = this._log.slice(idx);
      if (!this.done) {
        q = new AsyncQueue<Delivery | null>();
        this._subscribers.add(q);
      }
    });
    for (let offset = 0; offset < backlog.length; offset++) {
      yield new Delivery(backlog[offset], idx + offset + 1, true);
    }
    if (q === null) {
      await this.wait();
      return;
    }
    const activeQueue: AsyncQueue<Delivery | null> = q;
    try {
      while (true) {
        const item = await activeQueue.get();
        if (item === null) {
          if (this.done) {
            await this.wait();
          }
          return;
        }
        yield item;
      }
    } finally {
      await this._lock.run(() => {
        this._subscribers.delete(activeQueue);
      });
    }
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Delivery> {
    return this.subscribe(0);
  }

  async wait(): Promise<RunStatus> {
    await this._finished.wait();
    const task = this.task;
    if (task !== null && !task.done()) {
      try {
        await task;
      } catch {
        // Task rejection / cancellation is recorded on the Run status/error
      }
    }
    return this._status;
  }

  on_stop(fn: () => unknown): void {
    if (this._stop_requested) {
      this._fire_stop_listener(fn);
      return;
    }
    this._stop_listeners.push(fn);
  }

  private _fire_stop_listener(fn: () => unknown): void {
    try {
      const result = fn();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        Promise.resolve(result).catch((err) => {
          console.error(`run stop listener failed run=${this.id}`, err);
        });
      }
    } catch (err) {
      console.error(`run stop listener failed run=${this.id}`, err);
    }
  }

  async stop(): Promise<void> {
    if (this._stop_requested) {
      return;
    }
    this._stop_requested = true;
    for (const fn of this._stop_listeners) {
      this._fire_stop_listener(fn);
    }
  }

  toString(): string {
    return `<Run ${this.id} session=${this.session_id} ${this._status} log=${this._log.length} subs=${this._subscribers.size}>`;
  }
}

export class SessionRunActiveError extends Error {
  override readonly name = "SessionRunActiveError";
  readonly session_id: string;
  readonly run_id: string;

  constructor(session_id: string, run_id: string) {
    super(`session ${JSON.stringify(session_id)} already has active run ${JSON.stringify(run_id)}`);
    this.session_id = session_id;
    this.run_id = run_id;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class RunPool {
  private _by_session = new Map<string, Run>();
  private _by_id = new Map<string, Run>();

  add(run: Run): void {
    if (run.session_id) {
      this._by_session.set(run.session_id, run);
    }
    this._by_id.set(run.id, run);
  }

  find(session_id: string): Run | null {
    return this._by_session.get(session_id) ?? null;
  }

  get(run_id: string): Run | null {
    return this._by_id.get(run_id) ?? null;
  }

  discard(run: Run): void {
    this._by_id.delete(run.id);
    if (this._by_session.get(run.session_id) === run) {
      this._by_session.delete(run.session_id);
    }
  }

  active_sessions(): string[] {
    return Array.from(this._by_session.keys());
  }

  active(): Run[] {
    return Array.from(this._by_id.values());
  }

  get size(): number {
    return this._by_id.size;
  }

  get length(): number {
    return this._by_id.size;
  }
}
