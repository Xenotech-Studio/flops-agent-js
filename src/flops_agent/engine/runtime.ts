/**
 * Runtime — the public facade object for flops_agent.
 *
 * Mirror of Python `flops_agent/engine/runtime.py`.
 */
import crypto from "node:crypto";
import type { Agent } from "../entities/agent.js";
import { Query } from "../entities/query.js";
import { type MessageDict, Session, type SessionOptions } from "../entities/session.js";
import { type Database, InMemoryDatabase, type MaybePromise, sync_session } from "../seams/database.js";
import { DefaultToolExecutor, type ToolExecutor } from "../seams/executor.js";
import { type Inbox, MemoryInbox } from "../seams/inbox.js";
import type { LLMStreamClient } from "../seams/llm_client.js";
import type { RunMeta, RunStore } from "../seams/run_store.js";
import { DEFAULT_REGISTRY, ToolRegistry } from "../tools/registry.js";
import { normalize_tools } from "../tools/schema.js";
import { WireCodec } from "../wire.js";
import { AsyncLock, CancellableTask, CancelledError, sleep } from "./_async.js";
import { type Coalescer, Run, type RunOptions, RunPool, SessionRunActiveError } from "./execution.js";
import { Runner, type RunnerConstructor } from "./runner.js";

function _syncDbResult<T>(value: MaybePromise<T>, op: string): T {
  if (
    value !== null &&
    value !== undefined &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  ) {
    throw new TypeError(`${op} requires a synchronous Database implementation; use the async Runtime method instead.`);
  }
  return value as T;
}

const _RETRYABLE_STREAM_EXC_NAMES = new Set<string>([
  "MidStreamFallbackError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "ReadTimeout",
  "ConnectTimeout",
  "RemoteProtocolError",
]);

export interface LLMStreamRetryPolicyOptions {
  max_attempts?: number;
  backoffs?: ReadonlyArray<number>;
  is_retriable?: ((exc: unknown) => boolean) | null;
}

export class LLMStreamRetryPolicy {
  max_attempts: number;
  backoffs: readonly number[];
  is_retriable: ((exc: unknown) => boolean) | null;

  constructor(options: LLMStreamRetryPolicyOptions = {}) {
    this.max_attempts = options.max_attempts ?? 3;
    this.backoffs = options.backoffs ? [...options.backoffs] : [0.8, 2.0];
    this.is_retriable = options.is_retriable ?? null;
  }

  retriable(exc: unknown): boolean {
    if (exc instanceof CancelledError) {
      return false;
    }
    if (this.is_retriable !== null) {
      return Boolean(this.is_retriable(exc));
    }
    if (exc !== null && typeof exc === "object") {
      const status = (exc as { status_code?: unknown }).status_code;
      if (typeof status === "number" && Number.isInteger(status) && (status >= 500 || status === 408 || status === 425 || status === 429)) {
        return true;
      }
      const name = (exc as { name?: unknown; constructor?: { name?: string } }).name;
      const ctorName = (exc as { constructor?: { name?: string } }).constructor?.name;
      if ((typeof name === "string" && _RETRYABLE_STREAM_EXC_NAMES.has(name)) || (ctorName && _RETRYABLE_STREAM_EXC_NAMES.has(ctorName))) {
        return true;
      }
    }
    return false;
  }
}

export type SessionConstructor = new (session_id: string, options?: SessionOptions) => Session;
export type RunConstructor = new (run_id: string, options?: RunOptions) => Run;
export type CoalescerFactory = Coalescer | (() => Coalescer) | (new () => Coalescer);

export interface RuntimeOptions {
  llm?: LLMStreamClient | null;
  tools?: unknown[] | null;
  database?: Database | null;
  executor?: ToolExecutor | null;
  agent?: Agent | null;
  runner?: RunnerConstructor | null;
  coalescer?: CoalescerFactory | null;
  session_class?: SessionConstructor | null;
  run_class?: RunConstructor | null;
  run_store?: RunStore | null;
  inbox?: Inbox | null;
  wire?: WireCodec | null;
  model?: string | null;
  rescue_silent_reply?: boolean;
  reply_rescue_plan?: Record<string, unknown> | null;
  silent_reply_max_rescues?: number;
  llm_stream_retry?: LLMStreamRetryPolicy | null;
  registry?: ToolRegistry | null;
  completion_kwargs?: Record<string, unknown>;
  [extra_completion_kwarg: string]: unknown;
}

const _KNOWN_RUNTIME_OPTION_KEYS = new Set<string>([
  "llm",
  "tools",
  "database",
  "executor",
  "agent",
  "runner",
  "coalescer",
  "session_class",
  "run_class",
  "run_store",
  "inbox",
  "wire",
  "model",
  "rescue_silent_reply",
  "reply_rescue_plan",
  "silent_reply_max_rescues",
  "llm_stream_retry",
  "registry",
  "completion_kwargs",
]);

function _uuidHex(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export class Runtime {
  llm: LLMStreamClient | null;
  tools: unknown[] | null;
  registry: ToolRegistry;
  database: Database | null;
  executor: ToolExecutor;
  agent: Agent | null;
  runner: RunnerConstructor;
  coalescer: CoalescerFactory | null;
  session_class: SessionConstructor;
  run_class: RunConstructor;
  run_store: RunStore | null;
  inbox: Inbox;
  wire: WireCodec;
  model: string | null;
  rescue_silent_reply: boolean;
  reply_rescue_plan: Record<string, unknown> | null;
  silent_reply_max_rescues: number;
  llm_stream_retry: LLMStreamRetryPolicy | null;
  completion_kwargs: Record<string, unknown>;
  runs: RunPool;
  on_session_run_marked: ((session: Session, run_id: string) => void) | null = null;
  on_session_run_cleared: ((session: Session, run_id: string, reason: string) => void) | null = null;
  stop_poll_interval: number = 0.5;
  private _database_locks = new Map<string, { lock: AsyncLock; refs: number }>();

  constructor(options: RuntimeOptions = {}) {
    this.llm = options.llm ?? null;
    this.tools = options.tools ?? null;

    const [schemas, fn_map] = normalize_tools(options.tools ?? []);
    let registry = options.registry ?? null;
    if (registry === null && schemas.length > 0) {
      registry = new ToolRegistry();
    }
    this.registry = registry ?? DEFAULT_REGISTRY;
    for (const schema of schemas) {
      const fn = (schema["function"] && typeof schema["function"] === "object"
        ? schema["function"]
        : {}) as Record<string, unknown>;
      const name = String(fn["name"] ?? "");
      if (name) {
        this.registry.register_tool("/tools", name, schema, fn_map[name] ?? null);
      }
    }

    this.database = options.database ?? null;
    this.executor = options.executor ?? new DefaultToolExecutor();
    this.agent = options.agent ?? null;
    this.runner = options.runner ?? Runner;
    this.coalescer = options.coalescer ?? null;
    this.session_class = options.session_class ?? Session;
    this.run_class = options.run_class ?? Run;
    this.run_store = options.run_store ?? null;
    this.inbox = options.inbox ?? new MemoryInbox();
    this.wire = options.wire ?? new WireCodec();
    this.model = options.model ?? null;
    this.rescue_silent_reply = options.rescue_silent_reply ?? true;
    this.reply_rescue_plan = options.reply_rescue_plan ?? null;
    this.silent_reply_max_rescues = options.silent_reply_max_rescues ?? 1;
    this.llm_stream_retry = options.llm_stream_retry ?? null;

    const extra: Record<string, unknown> = { ...(options.completion_kwargs ?? {}) };
    for (const [k, v] of Object.entries(options)) {
      if (!_KNOWN_RUNTIME_OPTION_KEYS.has(k)) {
        extra[k] = v;
      }
    }
    this.completion_kwargs = extra;
    this.runs = new RunPool();
  }

  private async _with_database_lock<T>(
    session_id: string,
    owner_id: string,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    const key = `${owner_id}\0${session_id}`;
    let entry = this._database_locks.get(key);
    if (!entry) {
      entry = { lock: new AsyncLock(), refs: 0 };
      this._database_locks.set(key, entry);
    }
    entry.refs += 1;
    try {
      return await entry.lock.run(fn);
    } finally {
      entry.refs -= 1;
      if (entry.refs <= 0 && this._database_locks.get(key) === entry) {
        this._database_locks.delete(key);
      }
    }
  }

  private async _database_call<T>(session: Session, fn: () => T | Promise<T>): Promise<T> {
    return await this._with_database_lock(session.session_id, session.owner_id, fn);
  }

  // ── Per-session run-state convenience surface ───────────────────────────

  active_run(session_id: string, options?: { owner_id?: string }): string | null {
    const owner_id = options?.owner_id ?? "";
    const run = this.runs.find(session_id);
    if (run !== null && !run.done) {
      return run.id;
    }
    const store = this.run_store;
    if (store === null || typeof store.get_latest_run_id !== "function") {
      return null;
    }
    let rid: string;
    let meta: RunMeta | null;
    try {
      const rawRid = store.get_latest_run_id(owner_id, session_id);
      if (rawRid && typeof (rawRid as PromiseLike<unknown>).then === "function") {
        throw new TypeError("active_run requires a synchronous RunStore; use active_run_async instead.");
      }
      rid = String((rawRid as string) || "").trim();
      if (!rid) {
        return null;
      }
      const rawMeta = store.get_meta(rid);
      if (rawMeta && typeof (rawMeta as PromiseLike<unknown>).then === "function") {
        throw new TypeError("active_run requires a synchronous RunStore; use active_run_async instead.");
      }
      meta = rawMeta as RunMeta | null;
    } catch (err) {
      if (err instanceof TypeError) {
        throw err;
      }
      return null;
    }
    if (!meta) {
      return null;
    }
    const status = String(meta.status || "");
    const alive = status !== "done" && status !== "stopped" && status !== "failed" && status !== "suspended";
    return alive ? rid : null;
  }

  async active_run_async(session_id: string, options?: { owner_id?: string }): Promise<string | null> {
    const owner_id = options?.owner_id ?? "";
    const run = this.runs.find(session_id);
    if (run !== null && !run.done) {
      return run.id;
    }
    const store = this.run_store;
    if (store === null || typeof store.get_latest_run_id !== "function") {
      return null;
    }
    try {
      const rid = String((await Promise.resolve(store.get_latest_run_id(owner_id, session_id))) || "").trim();
      if (!rid) {
        return null;
      }
      const meta = await Promise.resolve(store.get_meta(rid));
      if (!meta) {
        return null;
      }
      const status = String(meta.status || "");
      const alive = status !== "done" && status !== "stopped" && status !== "failed" && status !== "suspended";
      return alive ? rid : null;
    } catch {
      return null;
    }
  }

  async stop_session(session_id: string, options?: { owner_id?: string }): Promise<string | null> {
    const owner_id = options?.owner_id ?? "";
    const run = this.runs.find(session_id);
    if (run !== null && !run.done) {
      await run.stop();
      return run.id;
    }
    const rid = await this.active_run_async(session_id, { owner_id });
    if (!rid || this.run_store === null || typeof this.run_store.request_stop !== "function") {
      return null;
    }
    try {
      await Promise.resolve(this.run_store.request_stop(rid));
    } catch (err) {
      console.error(`stop_session request_stop failed run=${rid}`, err);
      return null;
    }
    return rid;
  }

  async *sse_stream(run: { subscribe(from_cursor?: number): AsyncIterable<unknown> }, options?: { from_cursor?: number }): AsyncIterableIterator<string> {
    const from_cursor = options?.from_cursor ?? 0;
    for await (const delivery of run.subscribe(from_cursor)) {
      yield this.wire.delivery_to_sse(delivery);
    }
  }

  // ── Session active-run marker ────────────────────────────────────────────

  private _patch_session_meta(session: Session, fields: Record<string, unknown>): void {
    const database = this.database;
    if (database === null || typeof database.patch_meta !== "function") {
      return;
    }
    const res = database.patch_meta(session.session_id, { ...fields }, { owner_id: session.owner_id });
    _syncDbResult(res, "patch_meta");
  }

  async patch_session_meta(
    session: Session,
    patch: Readonly<Record<string, unknown>>,
    options?: { keys?: Readonly<Record<string, unknown>> | null },
  ): Promise<void> {
    const database = this.database;
    if (database === null || typeof database.patch_meta !== "function") {
      return;
    }
    const payload = { ...patch };
    if (Object.keys(payload).length === 0) {
      return;
    }
    await this._database_call(session, () =>
      database.patch_meta(session.session_id, payload, {
        owner_id: session.owner_id,
        keys: options?.keys ?? null,
      }),
    );
  }

  private async _patch_session_meta_async(session: Session, fields: Record<string, unknown>): Promise<void> {
    if (Object.keys(fields).length === 0) {
      return;
    }
    try {
      await this.patch_session_meta(session, fields);
    } catch (err) {
      console.error(`patch session meta failed session=${session.session_id}`, err);
    }
  }

  private _mark_session_active_run_local(session: Session, run_id: string): Record<string, unknown> | null {
    const f = session.active_run_field;
    const sf = session.active_run_started_field;
    if (!session.meta) {
      session.meta = {};
    }
    if (String(session.meta[f] ?? "").trim() === String(run_id)) {
      return null;
    }
    const now_iso = new Date().toISOString();
    session.meta[f] = run_id;
    session.meta[sf] = now_iso;
    return { [f]: run_id, [sf]: now_iso };
  }

  private _mark_session_active_run(session: Session, run_id: string): void {
    try {
      const fields = this._mark_session_active_run_local(session, run_id);
      if (fields === null) {
        return;
      }
      this._patch_session_meta(session, fields);
      if (this.on_session_run_marked !== null) {
        try {
          this.on_session_run_marked(session, run_id);
        } catch (err) {
          console.error(`on_session_run_marked failed session=${session.session_id}`, err);
        }
      }
    } catch (err) {
      console.error(`mark active run failed session=${session.session_id}`, err);
    }
  }

  private async _persist_marked_session_run(
    session: Session,
    run_id: string,
    fields: Record<string, unknown> | null,
  ): Promise<void> {
    if (fields === null) {
      return;
    }
    await this._patch_session_meta_async(session, fields);
    if (this.on_session_run_marked !== null) {
      try {
        this.on_session_run_marked(session, run_id);
      } catch (err) {
        console.error(`on_session_run_marked failed session=${session.session_id}`, err);
      }
    }
  }

  private _run_seems_live(run_id: string): boolean {
    const rid = String(run_id || "").trim();
    if (!rid) {
      return false;
    }
    const pooled = this.runs.get(rid);
    if (pooled !== null) {
      return !pooled.done;
    }
    const store = this.run_store;
    if (store === null) {
      return true;
    }
    try {
      const rawMeta = store.get_meta(rid);
      if (rawMeta && typeof (rawMeta as PromiseLike<unknown>).then === "function") {
        throw new TypeError("sync run liveness check requires a synchronous RunStore; use async Runtime methods instead.");
      }
      const meta = rawMeta as RunMeta | null;
      if (!meta) {
        return true;
      }
      const st = String(meta.status || "");
      return st !== "done" && st !== "stopped" && st !== "failed";
    } catch (err) {
      if (err instanceof TypeError) {
        throw err;
      }
      return true;
    }
  }

  private async _run_seems_live_async(run_id: string): Promise<boolean> {
    const rid = String(run_id || "").trim();
    if (!rid) {
      return false;
    }
    const pooled = this.runs.get(rid);
    if (pooled !== null) {
      return !pooled.done;
    }
    const store = this.run_store;
    if (store === null) {
      return true;
    }
    try {
      const meta = await Promise.resolve(store.get_meta(rid));
      if (!meta) {
        return true;
      }
      const st = String(meta.status || "");
      return st !== "done" && st !== "stopped" && st !== "failed";
    } catch {
      return true;
    }
  }

  private _clear_session_active_run(session: Session, run_id: string, reason: string = "finished"): void {
    try {
      const f = session.active_run_field;
      const sf = session.active_run_started_field;
      let stored = "";
      if (this.database !== null) {
        try {
          const meta_now =
            _syncDbResult(
              this.database.load_meta(session.session_id, { owner_id: session.owner_id }),
              "load_meta",
            ) ?? {};
          stored = String(meta_now[f] ?? "").trim();
        } catch (err) {
          if (err instanceof TypeError) {
            throw err;
          }
          stored = String(session.meta[f] ?? "").trim();
        }
      } else {
        stored = String(session.meta[f] ?? "").trim();
      }
      if (!stored) {
        return;
      }
      if (stored !== String(run_id) && this._run_seems_live(stored)) {
        return;
      }
      if (session.meta) {
        delete session.meta[f];
        delete session.meta[sf];
      }
      this._patch_session_meta(session, { [f]: null, [sf]: null });
      if (this.on_session_run_cleared !== null) {
        try {
          this.on_session_run_cleared(session, stored, reason);
        } catch (err) {
          console.error(`on_session_run_cleared failed session=${session.session_id}`, err);
        }
      }
    } catch (err) {
      console.error(`clear active run failed session=${session.session_id}`, err);
    }
  }

  clear_session_active_run(
    session_id: string,
    options?: { owner_id?: string; run_id?: string; reason?: string },
  ): void {
    const session = new this.session_class(session_id, { owner_id: options?.owner_id ?? "" });
    this._clear_session_active_run(session, options?.run_id ?? "", options?.reason ?? "cleared");
  }

  async clear_session_active_run_async(
    session_id: string,
    options?: { owner_id?: string; run_id?: string; reason?: string },
  ): Promise<void> {
    const session = new this.session_class(session_id, { owner_id: options?.owner_id ?? "" });
    await this._clear_session_active_run_async(session, options?.run_id ?? "", options?.reason ?? "cleared");
  }

  private async _clear_session_active_run_async(
    session: Session,
    run_id: string,
    reason: string = "finished",
  ): Promise<void> {
    const database = this.database;
    try {
      let clearedStored: string | null = null;
      await this._database_call(session, async () => {
        let stored = "";
        if (database !== null) {
          try {
            const meta_now =
              (await Promise.resolve(database.load_meta(session.session_id, { owner_id: session.owner_id }))) ?? {};
            stored = String(meta_now[session.active_run_field] ?? "").trim();
          } catch {
            stored = String(session.meta[session.active_run_field] ?? "").trim();
          }
        } else {
          stored = String(session.meta[session.active_run_field] ?? "").trim();
        }
        if (!stored) {
          return;
        }
        if (stored !== String(run_id) && (await this._run_seems_live_async(stored))) {
          return;
        }
        if (session.meta) {
          delete session.meta[session.active_run_field];
          delete session.meta[session.active_run_started_field];
        }
        if (database !== null && typeof database.patch_meta === "function") {
          await Promise.resolve(
            database.patch_meta(
              session.session_id,
              { [session.active_run_field]: null, [session.active_run_started_field]: null },
              { owner_id: session.owner_id },
            ),
          );
        }
        clearedStored = stored;
      });
      if (clearedStored !== null && this.on_session_run_cleared !== null) {
        this.on_session_run_cleared(session, clearedStored, reason);
      }
    } catch (err) {
      console.error(`clear active run failed session=${session.session_id}`, err);
    }
  }

  // ── Tool packages: session-level toggle ──────────────────────────────────

  open_packages(session: Session, package_paths: unknown): Record<string, unknown> {
    const [paths, err] = this._normalize_package_paths(package_paths, true);
    if (err !== null) {
      return err;
    }
    if (paths.length === 0) {
      return { success: false, error: "No valid tool package paths to open were provided" };
    }
    const opened = new Set<string>(session.opened_packages);
    for (const p of paths) {
      opened.add(p);
    }
    const result = Array.from(opened).sort();
    this._set_opened_packages(session, result);
    return {
      success: true,
      [session.opened_packages_field]: result,
      message: `Opened ${paths.length} tool package(s) (${result.length} currently open)`,
    };
  }

  close_packages(session: Session, package_paths: unknown): Record<string, unknown> {
    const [paths, err] = this._normalize_package_paths(package_paths, false);
    if (err !== null) {
      return err;
    }
    const opened = new Set<string>(session.opened_packages);
    for (const p of paths) {
      opened.delete(p);
    }
    const result = Array.from(opened).sort();
    this._set_opened_packages(session, result);
    return {
      success: true,
      [session.opened_packages_field]: result,
      message: `Closed ${paths.length} tool package(s) (${result.length} currently open)`,
    };
  }

  async open_packages_async(session: Session, package_paths: unknown): Promise<Record<string, unknown>> {
    const [paths, err] = this._normalize_package_paths(package_paths, true);
    if (err !== null) {
      return err;
    }
    if (paths.length === 0) {
      return { success: false, error: "No valid tool package paths to open were provided" };
    }
    const opened = new Set<string>(session.opened_packages);
    for (const p of paths) {
      opened.add(p);
    }
    const result = Array.from(opened).sort();
    session.set_opened_packages(result);
    await this._patch_session_meta_async(session, { [session.opened_packages_field]: [...result] });
    return {
      success: true,
      [session.opened_packages_field]: result,
      message: `Opened ${paths.length} tool package(s) (${result.length} currently open)`,
    };
  }

  async close_packages_async(session: Session, package_paths: unknown): Promise<Record<string, unknown>> {
    const [paths, err] = this._normalize_package_paths(package_paths, false);
    if (err !== null) {
      return err;
    }
    const opened = new Set<string>(session.opened_packages);
    for (const p of paths) {
      opened.delete(p);
    }
    const result = Array.from(opened).sort();
    session.set_opened_packages(result);
    await this._patch_session_meta_async(session, { [session.opened_packages_field]: [...result] });
    return {
      success: true,
      [session.opened_packages_field]: result,
      message: `Closed ${paths.length} tool package(s) (${result.length} currently open)`,
    };
  }

  private _normalize_package_paths(
    package_paths: unknown,
    must_exist: boolean,
  ): [string[], Record<string, unknown> | null] {
    let rawList: unknown = package_paths;
    if (typeof rawList === "string") {
      rawList = [rawList];
    }
    if (!Array.isArray(rawList) || !rawList.every((p) => typeof p === "string")) {
      return [[], { success: false, error: "package_paths must be a list of strings" }];
    }
    const out: string[] = [];
    for (const raw of rawList as string[]) {
      const p = (raw || "").trim();
      if (!p || p === "/tools") {
        continue;
      }
      if (must_exist) {
        if (!p.startsWith("/tools/")) {
          return [[], { success: false, error: `Invalid tool package path: ${p} (must start with /tools/)` }];
        }
        if (!this.registry.has_package(p)) {
          return [[], { success: false, error: `Tool package does not exist or is empty: ${p}` }];
        }
      }
      out.push(p);
    }
    return [out, null];
  }

  private _set_opened_packages(session: Session, paths: string[]): void {
    session.set_opened_packages(paths);
    this._patch_session_meta(session, { [session.opened_packages_field]: [...paths] });
  }

  // ── Session suspended marker ─────────────────────────────────────────────

  mark_session_suspended(session: Session, marker: Record<string, unknown>): void {
    try {
      const f = session.suspended_field;
      if (!session.meta) {
        session.meta = {};
      }
      const payload = { ...(marker || {}) };
      session.meta[f] = payload;
      this._patch_session_meta(session, { [f]: payload });
    } catch (err) {
      console.error(`mark session suspended failed session=${session.session_id}`, err);
    }
  }

  async mark_session_suspended_async(session: Session, marker: Record<string, unknown>): Promise<void> {
    try {
      const f = session.suspended_field;
      if (!session.meta) {
        session.meta = {};
      }
      const payload = { ...(marker || {}) };
      session.meta[f] = payload;
      await this._patch_session_meta_async(session, { [f]: payload });
    } catch (err) {
      console.error(`mark session suspended failed session=${session.session_id}`, err);
    }
  }

  private _clear_session_suspended(session: Session, run_id: string = ""): void {
    try {
      const f = session.suspended_field;
      let stored: unknown = null;
      if (this.database !== null) {
        try {
          const meta_now =
            _syncDbResult(
              this.database.load_meta(session.session_id, { owner_id: session.owner_id }),
              "load_meta",
            ) ?? {};
          stored = meta_now[f];
        } catch (err) {
          if (err instanceof TypeError) {
            throw err;
          }
          stored = session.meta[f];
        }
      } else {
        stored = session.meta[f];
      }
      if (!stored) {
        return;
      }
      const marker_rid =
        stored && typeof stored === "object" && !Array.isArray(stored)
          ? String((stored as Record<string, unknown>)["run_id"] ?? "").trim()
          : "";
      if (run_id && marker_rid && marker_rid !== String(run_id) && this._run_seems_live(marker_rid)) {
        return;
      }
      if (session.meta) {
        delete session.meta[f];
      }
      this._patch_session_meta(session, { [f]: null });
    } catch (err) {
      console.error(`clear session suspended failed session=${session.session_id}`, err);
    }
  }

  settle_session_markers(
    session: Session,
    run_id: string,
    suspend_marker: Record<string, unknown> | null,
  ): void {
    this._clear_session_active_run(session, run_id);
    try {
      if (suspend_marker !== null) {
        if (Object.keys(suspend_marker).length > 0 && !(session.meta ?? {})[session.suspended_field]) {
          const payload: Record<string, unknown> = { ...suspend_marker };
          if (!("run_id" in payload)) {
            payload["run_id"] = run_id;
          }
          this.mark_session_suspended(session, payload);
        }
      } else {
        this._clear_session_suspended(session, run_id);
      }
    } catch (err) {
      console.error(`suspend marker lifecycle failed run=${run_id}`, err);
    }
  }

  private async _clear_session_suspended_async(session: Session, run_id: string = ""): Promise<void> {
    const database = this.database;
    try {
      await this._database_call(session, async () => {
        let stored: unknown = null;
        if (database !== null) {
          try {
            const meta_now =
              (await Promise.resolve(database.load_meta(session.session_id, { owner_id: session.owner_id }))) ?? {};
            stored = meta_now[session.suspended_field];
          } catch {
            stored = session.meta[session.suspended_field];
          }
        } else {
          stored = session.meta[session.suspended_field];
        }
        if (!stored) {
          return;
        }
        const marker_rid =
          stored && typeof stored === "object" && !Array.isArray(stored)
            ? String((stored as Record<string, unknown>)["run_id"] ?? "").trim()
            : "";
        if (run_id && marker_rid && marker_rid !== String(run_id) && (await this._run_seems_live_async(marker_rid))) {
          return;
        }
        if (session.meta) {
          delete session.meta[session.suspended_field];
        }
        if (database !== null && typeof database.patch_meta === "function") {
          await Promise.resolve(
            database.patch_meta(session.session_id, { [session.suspended_field]: null }, { owner_id: session.owner_id }),
          );
        }
      });
    } catch (err) {
      console.error(`clear session suspended failed session=${session.session_id}`, err);
    }
  }

  async settle_session_markers_async(
    session: Session,
    run_id: string,
    suspend_marker: Record<string, unknown> | null,
  ): Promise<void> {
    await this._clear_session_active_run_async(session, run_id);
    try {
      if (suspend_marker !== null) {
        if (Object.keys(suspend_marker).length > 0 && !(session.meta ?? {})[session.suspended_field]) {
          const payload: Record<string, unknown> = { ...suspend_marker };
          if (!("run_id" in payload)) {
            payload["run_id"] = run_id;
          }
          await this.mark_session_suspended_async(session, payload);
        }
      } else {
        await this._clear_session_suspended_async(session, run_id);
      }
    } catch (err) {
      console.error(`suspend marker lifecycle failed run=${run_id}`, err);
    }
  }

  clear_session_suspended(
    session_id: string,
    options?: { owner_id?: string; run_id?: string; reason?: string },
  ): void {
    const session = new this.session_class(session_id, { owner_id: options?.owner_id ?? "" });
    this._clear_session_suspended(session, options?.run_id ?? "");
  }

  async clear_session_suspended_async(
    session_id: string,
    options?: { owner_id?: string; run_id?: string; reason?: string },
  ): Promise<void> {
    const session = new this.session_class(session_id, { owner_id: options?.owner_id ?? "" });
    await this._clear_session_suspended_async(session, options?.run_id ?? "");
  }

  async clear_session_suspended_if(
    session: Session,
    predicate: (stored: unknown) => boolean,
    options?: { keys?: Readonly<Record<string, unknown>> | null },
  ): Promise<boolean> {
    const database = this.database;
    const keys = options?.keys ?? null;
    return await this._database_call(session, async () => {
      let stored: unknown = null;
      if (database !== null) {
        const meta_now =
          (await Promise.resolve(
            database.load_meta(session.session_id, { owner_id: session.owner_id, keys }),
          )) ?? {};
        stored = meta_now[session.suspended_field];
      } else if (session.meta) {
        stored = session.meta[session.suspended_field];
      }
      if (!predicate(stored)) {
        return false;
      }
      if (session.meta) {
        delete session.meta[session.suspended_field];
      }
      if (database !== null && typeof database.patch_meta === "function") {
        await Promise.resolve(
          database.patch_meta(
            session.session_id,
            { [session.suspended_field]: null },
            { owner_id: session.owner_id, keys },
          ),
        );
      }
      return true;
    });
  }

  // ── Out-of-turn input delivery ───────────────────────────────────────────

  deliver(session_id: string, message: MessageDict, options?: { when?: string }): void {
    const when = options?.when ?? "turn";
    if (typeof this.inbox.push !== "function") {
      throw new TypeError(`${this.inbox.constructor?.name ?? "Inbox"} has no push(); enqueue via its own API`);
    }
    this.inbox.push(session_id, message, { deliver: when });
  }

  // ── Session loading ──────────────────────────────────────────────────────

  load_session_sync(
    session_id: string,
    options?: {
      owner_id?: string;
      keys?: Readonly<Record<string, unknown>> | null;
      create_if_missing?: true;
    },
  ): Session;
  load_session_sync(
    session_id: string,
    options: {
      owner_id?: string;
      keys?: Readonly<Record<string, unknown>> | null;
      create_if_missing: false;
    },
  ): Session | null;
  load_session_sync(
    session_id: string,
    options?: {
      owner_id?: string;
      keys?: Readonly<Record<string, unknown>> | null;
      create_if_missing?: boolean;
    },
  ): Session | null {
    const owner_id = options?.owner_id ?? "";
    const keys = options?.keys ?? null;
    const create_if_missing = options?.create_if_missing ?? true;
    let meta: Record<string, unknown> | null = null;
    let messages: MessageDict[] = [];
    let exists = false;
    if (this.database !== null) {
      meta = _syncDbResult(this.database.load_meta(session_id, { owner_id, keys }), "load_meta");
      if (typeof this.database.open_session_messages === "function") {
        const opened = _syncDbResult(
          this.database.open_session_messages(session_id, { owner_id, keys, meta }),
          "open_session_messages",
        );
        messages = opened ?? [];
        exists = meta !== null || messages.length > 0;
      } else {
        const count = _syncDbResult(this.database.count_messages(session_id, { owner_id }), "count_messages");
        exists = meta !== null || count > 0;
        if (exists) {
          messages = _syncDbResult(this.database.load_messages(session_id, { owner_id, keys }), "load_messages");
        }
      }
    }
    if (!exists && !create_if_missing) {
      return null;
    }
    return new this.session_class(session_id, {
      owner_id,
      messages,
      meta: { ...(meta ?? {}) },
    });
  }

  async load_session(
    session_id: string,
    options?: {
      owner_id?: string;
      keys?: Readonly<Record<string, unknown>> | null;
      create_if_missing?: true;
    },
  ): Promise<Session>;
  async load_session(
    session_id: string,
    options: {
      owner_id?: string;
      keys?: Readonly<Record<string, unknown>> | null;
      create_if_missing: false;
    },
  ): Promise<Session | null>;
  async load_session(
    session_id: string,
    options?: {
      owner_id?: string;
      keys?: Readonly<Record<string, unknown>> | null;
      create_if_missing?: boolean;
    },
  ): Promise<Session | null> {
    const owner_id = options?.owner_id ?? "";
    const keys = options?.keys ?? null;
    const create_if_missing = options?.create_if_missing ?? true;
    return await this._with_database_lock(session_id, owner_id, async () => {
      let meta: Record<string, unknown> | null = null;
      let messages: MessageDict[] = [];
      let exists = false;
      if (this.database !== null) {
        meta = await Promise.resolve(this.database.load_meta(session_id, { owner_id, keys }));
        if (typeof this.database.open_session_messages === "function") {
          const opened = await Promise.resolve(
            this.database.open_session_messages(session_id, { owner_id, keys, meta }),
          );
          messages = opened ?? [];
          exists = meta !== null || messages.length > 0;
        } else {
          const count = await Promise.resolve(this.database.count_messages(session_id, { owner_id }));
          exists = meta !== null || count > 0;
          if (exists) {
            messages = await Promise.resolve(this.database.load_messages(session_id, { owner_id, keys }));
          }
        }
      }
      if (!exists && !create_if_missing) {
        return null;
      }
      return new this.session_class(session_id, {
        owner_id,
        messages,
        meta: { ...(meta ?? {}) },
      });
    });
  }

  save_session_sync(
    session: Session,
    options?: { keys?: Readonly<Record<string, unknown>> | null },
  ): void {
    const keys = options?.keys ?? null;
    if (this.database === null) {
      return;
    }
    _syncDbResult(
      this.database.create_session(session.session_id, {
        owner_id: session.owner_id,
        meta: { ...(session.meta ?? {}) },
      }),
      "create_session",
    );
    sync_session(this.database, session, { keys });
    if (session.meta && Object.keys(session.meta).length > 0) {
      _syncDbResult(
        this.database.patch_meta(session.session_id, { ...session.meta }, {
          owner_id: session.owner_id,
          keys,
        }),
        "patch_meta",
      );
    }
  }

  async save_session(
    session: Session,
    options?: { keys?: Readonly<Record<string, unknown>> | null },
  ): Promise<void> {
    const database = this.database;
    const keys = options?.keys ?? null;
    if (database === null) {
      return;
    }
    await this._database_call(session, async () => {
      await Promise.resolve(
        database.create_session(session.session_id, {
          owner_id: session.owner_id,
          meta: { ...(session.meta ?? {}) },
        }),
      );
      await this._sync_session_async(database, session, { keys });
      if (session.meta && Object.keys(session.meta).length > 0) {
        await Promise.resolve(
          database.patch_meta(session.session_id, { ...session.meta }, {
            owner_id: session.owner_id,
            keys,
          }),
        );
      }
    });
  }

  private async _sync_session_async(
    database: Database,
    session: Session,
    options?: { keys?: Readonly<Record<string, unknown>> | null },
  ): Promise<number> {
    const keys = options?.keys ?? null;
    if (typeof database.synchronize_session === "function") {
      return await Promise.resolve(database.synchronize_session(session, { keys }));
    }
    const session_id = session.session_id;
    const owner = session.owner_id;
    const stored = await Promise.resolve(database.count_messages(session_id, { owner_id: owner }));
    const current = session.messages.length;
    if (current > stored) {
      await Promise.resolve(
        database.append_messages(session_id, session.messages.slice(stored), {
          owner_id: owner,
          keys,
        }),
      );
      return current - stored;
    }
    if (current < stored) {
      await Promise.resolve(database.truncate_messages(session_id, { keep: current, owner_id: owner }));
      return current - stored;
    }
    if (current > 0 && typeof database.replace_message === "function") {
      await Promise.resolve(
        database.replace_message(session_id, current - 1, session.messages[current - 1]!, {
          owner_id: owner,
          keys,
        }),
      );
    }
    return 0;
  }

  async persist_session_delta(
    session: Session,
    options?: { keys?: Readonly<Record<string, unknown>> | null },
  ): Promise<number> {
    const database = this.database;
    if (database === null) {
      return 0;
    }
    return await this._database_call(session, () => this._sync_session_async(database, session, options));
  }

  async replace_session_message(
    session: Session,
    index: number,
    options?: { keys?: Readonly<Record<string, unknown>> | null },
  ): Promise<void> {
    const database = this.database;
    if (
      database === null ||
      typeof database.replace_message !== "function" ||
      index < 0 ||
      index >= session.messages.length
    ) {
      return;
    }
    await this._database_call(session, async () => {
      await Promise.resolve(
        database.replace_message!(session.session_id, index, session.messages[index]!, {
          owner_id: session.owner_id,
          keys: options?.keys ?? null,
        }),
      );
    });
  }

  // ── Running a turn ───────────────────────────────────────────────────────

  start(
    session: Session,
    query: Query | null = null,
    options?: {
      run_id?: string | null;
      keys?: Readonly<Record<string, unknown>> | null;
      context?: unknown;
    },
  ): Run {
    const existing = this.runs.find(session.session_id);
    if (existing !== null && !existing.done) {
      throw new SessionRunActiveError(session.session_id, existing.id);
    }
    const run = new this.run_class(options?.run_id || _uuidHex(), {
      session_id: session.session_id,
      owner_id: session.owner_id,
      coalescer: this._new_coalescer(),
      store: this.run_store,
    });
    const runner = new this.runner({ runtime: this, session, query, run });
    if (options?.keys != null) {
      runner.keys = options.keys;
    }
    runner.context = options?.context ?? null;
    this.runs.add(run);

    let marker_fields: Record<string, unknown> | null = null;
    if (this.database !== null && this.database.constructor === InMemoryDatabase) {
      this._mark_session_active_run(session, run.id);
      marker_fields = null;
    } else {
      marker_fields = this._mark_session_active_run_local(session, run.id);
    }

    run.task = new CancellableTask<void>(async (signal) => {
      try {
        await this._persist_marked_session_run(session, run.id, marker_fields);
        await run.initialize_store();
        await runner.drive(signal);
      } finally {
        this.runs.discard(run);
      }
    });
    this._spawn_stop_watcher(run);
    return run;
  }

  private _spawn_stop_watcher(run: Run): void {
    const store = this.run_store;
    if (!store || typeof store.stop_requested !== "function") {
      return;
    }
    const probe = store.stop_requested.bind(store);
    const intervalMs = Math.max(10, Math.round(this.stop_poll_interval * 1000));

    const watch = async (): Promise<void> => {
      // Register a single waiter on run.wait() outside the polling loop so
      // long runs never accumulate AsyncEvent._waiters entries per tick.
      const donePromise = run.wait().then(() => "done" as const);
      while (!run.done) {
        try {
          if (await Promise.resolve(probe(run.id))) {
            await run.stop();
            return;
          }
        } catch (err) {
          console.warn("stop watcher probe failed (treated as not-stopped):", err);
        }
        const tickAbort = new AbortController();
        const winner = await Promise.race([
          donePromise,
          sleep(intervalMs, tickAbort.signal).then(
            () => "tick" as const,
            () => "done" as const,
          ),
        ]);
        tickAbort.abort();
        if (winner === "done") {
          return;
        }
      }
    };
    void watch();
  }

  // ── Resuming after a restart ─────────────────────────────────────────────

  async recover(
    resume: (meta: RunMeta) => Promise<unknown> | unknown,
    options?: { on_gave_up?: ((meta: RunMeta) => Promise<unknown> | unknown) | null },
  ): Promise<number> {
    const store = this.run_store;
    if (store === null || typeof store.list_active_run_ids !== "function" || typeof store.mark_resuming !== "function") {
      return 0;
    }
    let run_ids: string[];
    try {
      run_ids = await Promise.resolve(store.list_active_run_ids());
    } catch (err) {
      console.warn("recover: list_active_run_ids failed", err);
      return 0;
    }
    if (!run_ids || run_ids.length === 0) {
      return 0;
    }
    let scheduled = 0;
    const on_gave_up = options?.on_gave_up ?? null;
    for (const rid of run_ids) {
      try {
        const meta = await Promise.resolve(store.get_meta(rid));
        if (!meta) {
          if (typeof store.delete_run === "function") {
            await Promise.resolve(store.delete_run(rid));
          }
          continue;
        }
        const resumeCount = await Promise.resolve(store.mark_resuming(rid));
        if (resumeCount === 0) {
          if (on_gave_up !== null) {
            try {
              await Promise.resolve(on_gave_up(meta));
            } catch (err) {
              console.error(`recover: on_gave_up failed run=${rid}`, err);
            }
          }
          continue;
        }
        void this._resume_one(resume, meta, rid);
        scheduled += 1;
      } catch (err) {
        console.error(`recover: scheduling failed run=${rid}`, err);
      }
    }
    return scheduled;
  }

  private async _resume_one(
    resume: (meta: RunMeta) => Promise<unknown> | unknown,
    meta: RunMeta,
    rid: string,
  ): Promise<void> {
    try {
      await Promise.resolve(resume(meta));
    } catch (err) {
      console.error(`recover: resume hook failed run=${rid}`, err);
    }
  }

  async *ask(text: string, options?: { session?: Session | null }): AsyncIterableIterator<unknown> {
    const session = options?.session ?? new this.session_class(_uuidHex());
    const run = this.start(session, Query.text(text));
    for await (const delivery of run) {
      yield delivery.event;
    }
  }

  private _new_coalescer(): Coalescer | null {
    const factory = this.coalescer;
    if (factory === null) {
      return null;
    }
    if (typeof factory === "function") {
      try {
        return (factory as () => Coalescer)();
      } catch {
        return new (factory as new () => Coalescer)();
      }
    }
    return factory;
  }

  // ── Interruption ─────────────────────────────────────────────────────────

  async stop(session_id: string): Promise<boolean> {
    const run = this.runs.find(session_id);
    if (run === null) {
      return false;
    }
    await run.stop();
    return true;
  }

  async shutdown(): Promise<number> {
    const pending = this.runs.active().filter((run) => !run.done);
    await Promise.all(pending.map((run) => run.interrupt_for_shutdown()));
    return pending.length;
  }

  with_overrides(overrides: RuntimeOptions): Runtime {
    const merged_completion_kwargs: Record<string, unknown> = {
      ...this.completion_kwargs,
      ...(overrides.completion_kwargs ?? {}),
    };
    for (const [k, v] of Object.entries(overrides)) {
      if (!_KNOWN_RUNTIME_OPTION_KEYS.has(k)) {
        merged_completion_kwargs[k] = v;
      }
    }
    const base: RuntimeOptions = {
      llm: this.llm,
      tools: this.tools,
      database: this.database,
      executor: this.executor,
      agent: this.agent,
      runner: this.runner,
      coalescer: this.coalescer,
      session_class: this.session_class,
      run_class: this.run_class,
      run_store: this.run_store,
      inbox: this.inbox,
      wire: this.wire,
      model: this.model,
      rescue_silent_reply: this.rescue_silent_reply,
      reply_rescue_plan: this.reply_rescue_plan,
      silent_reply_max_rescues: this.silent_reply_max_rescues,
      llm_stream_retry: this.llm_stream_retry,
      registry: this.registry,
      ...overrides,
      completion_kwargs: merged_completion_kwargs,
    };
    const derived = new Runtime(base);
    derived.on_session_run_marked = this.on_session_run_marked;
    derived.on_session_run_cleared = this.on_session_run_cleared;
    derived.stop_poll_interval = this.stop_poll_interval;
    derived.runs = this.runs;
    if (derived.database === this.database) {
      derived._database_locks = this._database_locks;
    }
    return derived;
  }

  toString(): string {
    return `<Runtime runner=${this.runner.name} tools=${(this.tools ?? []).length} active_runs=${this.runs.size}>`;
  }
}
