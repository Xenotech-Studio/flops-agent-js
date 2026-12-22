/**
 * Internal JS/TS async concurrency primitives mirroring Python `asyncio`:
 * `CancelledError`, `AsyncLock`, `AsyncEvent`, `AsyncQueue`, `CancellableTask`.
 *
 * This module is an internal runtime-adaptation layer (not part of Python's
 * public API) so that `engine/execution.ts`, `engine/runtime.ts`,
 * `engine/runner.ts`, `seams/inbox.ts`, and `executor/link.ts` preserve the
 * exact Python control flow, lock ordering, and cancellation semantics.
 */

export class CancelledError extends Error {
  override readonly name = "CancelledError";

  constructor(message: string = "Task cancelled") {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class TimeoutError extends Error {
  override readonly name = "TimeoutError";

  constructor(message: string = "Operation timed out") {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class AsyncLock {
  private _locked = false;
  private _waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new CancelledError();
    }
    if (!this._locked) {
      this._locked = true;
      return this._release.bind(this);
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err: unknown) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = (): void => {
        const idx = this._waiters.indexOf(entry);
        if (idx >= 0) {
          this._waiters.splice(idx, 1);
        }
        reject(new CancelledError());
      };
      const cleanup = (): void => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this._waiters.push(entry);
    });
    return this._release.bind(this);
  }

  private _release(): void {
    const next = this._waiters.shift();
    if (next) {
      next.resolve();
    } else {
      this._locked = false;
    }
  }

  async run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export class AsyncEvent {
  private _flag = false;
  private _waiters = new Set<{ resolve: () => void; reject: (err: unknown) => void }>();

  is_set(): boolean {
    return this._flag;
  }

  set(): void {
    if (this._flag) {
      return;
    }
    this._flag = true;
    for (const waiter of this._waiters) {
      waiter.resolve();
    }
    this._waiters.clear();
  }

  clear(): void {
    this._flag = false;
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (this._flag) {
      return Promise.resolve();
    }
    if (signal?.aborted) {
      return Promise.reject(new CancelledError());
    }
    return new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err: unknown) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = (): void => {
        this._waiters.delete(entry);
        reject(new CancelledError());
      };
      const cleanup = (): void => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this._waiters.add(entry);
    });
  }
}

export class AsyncQueue<T> {
  private _items: T[] = [];
  private _waiters: Array<{ resolve: (value: T) => void; reject: (err: unknown) => void }> = [];

  put_nowait(item: T): void {
    const waiter = this._waiters.shift();
    if (waiter) {
      waiter.resolve(item);
    } else {
      this._items.push(item);
    }
  }

  get(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    if (this._items.length > 0) {
      return Promise.resolve(this._items.shift()!);
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(new CancelledError());
    }
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const entry = {
        resolve: (value: T) => {
          cleanup();
          resolve(value);
        },
        reject: (err: unknown) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = (): void => {
        const idx = this._waiters.indexOf(entry);
        if (idx >= 0) {
          this._waiters.splice(idx, 1);
        }
        cleanup();
        reject(new CancelledError());
      };
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (options?.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const idx = this._waiters.indexOf(entry);
          if (idx >= 0) {
            this._waiters.splice(idx, 1);
          }
          cleanup();
          reject(new TimeoutError(`Timed out after ${options.timeoutMs}ms`));
        }, Math.max(0, options.timeoutMs));
      }
      this._waiters.push(entry);
    });
  }

  get size(): number {
    return this._items.length;
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new CancelledError());
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, Math.max(0, ms));
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Lightweight task handle mirroring Python's `asyncio.Task` cancellation and
 * state inspection contract (`done()`, `cancelled()`, `cancel()`, `result()`,
 * `exception()`).
 */
export class CancellableTask<T = unknown> implements PromiseLike<T> {
  readonly controller: AbortController;
  private readonly _promise: Promise<T>;
  private _done = false;
  private _cancelled = false;
  private _hasResult = false;
  private _value: T | undefined;
  private _error: unknown = null;

  constructor(fn: (signal: AbortSignal) => Promise<T>) {
    this.controller = new AbortController();
    this._promise = Promise.resolve()
      .then(() => fn(this.controller.signal))
      .then(
        (val) => {
          this._done = true;
          this._hasResult = true;
          this._value = val;
          return val;
        },
        (err) => {
          this._done = true;
          if (err instanceof CancelledError) {
            this._cancelled = true;
          } else {
            this._error = err;
          }
          throw err;
        },
      );
    // Prevent unhandled rejection noise when caller inspects status via wait()/exception().
    this._promise.catch(() => {});
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  cancel(): boolean {
    if (this._done) {
      return false;
    }
    this.controller.abort(new CancelledError());
    return true;
  }

  done(): boolean {
    return this._done;
  }

  cancelled(): boolean {
    return this._cancelled;
  }

  exception(): unknown {
    return this._error;
  }

  result(): T {
    if (!this._done) {
      throw new Error("Task is not done");
    }
    if (this._cancelled) {
      throw new CancelledError();
    }
    if (!this._hasResult) {
      throw this._error;
    }
    return this._value as T;
  }

  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this._promise.then(onfulfilled, onrejected);
  }
}
