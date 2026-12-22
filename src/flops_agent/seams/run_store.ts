/**
 * RunStore — persistence protocol for run logs and terminal state.
 *
 * Mirror of Python `flops_agent/seams/run_store.py`.
 */
import type { DispatchRecord } from "../entities/contracts.js";
import type { MaybePromise } from "./database.js";

export interface RunStore {
  create_run(run_id: string, owner_id: string, session_id: string): MaybePromise<void>;
  append_chunks(run_id: string, parts: unknown[]): MaybePromise<void>;
  replace_chunk?(run_id: string, index: number, part: unknown): MaybePromise<boolean>;
  mark_finished(run_id: string, status?: string): MaybePromise<void>;
  mark_interrupted(run_id: string): MaybePromise<void>;
  request_stop?(run_id: string): MaybePromise<void>;
  stop_requested?(run_id: string): MaybePromise<boolean>;
  list_active_run_ids?(): MaybePromise<string[]>;
  mark_resuming?(run_id: string): MaybePromise<number>;
  delete_run?(run_id: string): MaybePromise<void>;
  get_meta(run_id: string): MaybePromise<RunMeta | null>;
  get_latest_run_id?(owner_id: string, session_id: string): MaybePromise<string>;
  buffer_range(run_id: string, start: number): MaybePromise<unknown[]>;
  buffer_len?(run_id: string): MaybePromise<number>;
  record_dispatch?(
    run_id: string,
    tool_call_id: string,
    record: Readonly<Record<string, unknown>>,
  ): MaybePromise<void>;
  pending_dispatches?(run_id: string): MaybePromise<Record<string, DispatchRecord>>;
  clear_dispatches?(run_id: string): MaybePromise<void>;
}

export class RunMeta {
  run_id: string;
  owner_id: string;
  session_id: string;
  status: string;
  created_at: number;
  finished_at: number | null;
  resume_count: number;

  constructor(
    run_id: string,
    owner_id: string,
    session_id: string,
    status: string,
    created_at: number,
    finished_at: number | null = null,
    resume_count: number = 0,
  ) {
    this.run_id = run_id;
    this.owner_id = owner_id;
    this.session_id = session_id;
    this.status = status;
    this.created_at = created_at;
    this.finished_at = finished_at;
    this.resume_count = resume_count;
  }
}

export class InMemoryRunStore implements RunStore {
  private _buffers = new Map<string, unknown[]>();
  private _meta = new Map<string, RunMeta>();
  private _stop = new Set<string>();
  private _latest = new Map<string, string>();
  private _dispatches = new Map<string, Map<string, DispatchRecord>>();

  private _latestKey(owner_id: string, session_id: string): string {
    return `${owner_id}\0${session_id}`;
  }

  create_run(run_id: string, owner_id: string, session_id: string): void {
    if (this._meta.has(run_id)) {
      return;
    }
    this._meta.set(run_id, new RunMeta(run_id, owner_id, session_id, "running", Date.now() / 1000));
    if (!this._buffers.has(run_id)) {
      this._buffers.set(run_id, []);
    }
    this._latest.set(this._latestKey(owner_id, session_id), run_id);
  }

  get_latest_run_id(owner_id: string, session_id: string): string {
    return this._latest.get(this._latestKey(owner_id, session_id)) ?? "";
  }

  append_chunks(run_id: string, parts: unknown[]): void {
    let buf = this._buffers.get(run_id);
    if (!buf) {
      buf = [];
      this._buffers.set(run_id, buf);
    }
    buf.push(...parts);
  }

  buffer_range(run_id: string, start: number): unknown[] {
    const buf = this._buffers.get(run_id) ?? [];
    return buf.slice(Math.max(0, start));
  }

  buffer_len(run_id: string): number {
    return (this._buffers.get(run_id) ?? []).length;
  }

  replace_chunk(run_id: string, index: number, part: unknown): boolean {
    const buf = this._buffers.get(run_id);
    if (!buf || index < 0 || index >= buf.length) {
      return false;
    }
    buf[index] = part;
    return true;
  }

  get_meta(run_id: string): RunMeta | null {
    return this._meta.get(run_id) ?? null;
  }

  mark_finished(run_id: string, status: string = "done"): void {
    const m = this._meta.get(run_id);
    if (m) {
      m.status = status;
      m.finished_at = Date.now() / 1000;
    }
  }

  mark_interrupted(run_id: string): void {
    const m = this._meta.get(run_id);
    if (m) {
      m.status = "interrupted";
    }
  }

  request_stop(run_id: string): void {
    this._stop.add(run_id);
  }

  stop_requested(run_id: string): boolean {
    return this._stop.has(run_id);
  }

  list_active_run_ids(): string[] {
    const out: string[] = [];
    for (const [rid, m] of this._meta.entries()) {
      if (m.status === "running" || m.status === "interrupted") {
        out.push(rid);
      }
    }
    return out;
  }

  mark_resuming(run_id: string): number {
    const m = this._meta.get(run_id);
    if (!m) {
      return 0;
    }
    m.status = "running";
    m.resume_count += 1;
    return m.resume_count;
  }

  delete_run(run_id: string): void {
    this._meta.delete(run_id);
    this._buffers.delete(run_id);
    this._dispatches.delete(run_id);
  }

  record_dispatch(run_id: string, tool_call_id: string, record: Readonly<Record<string, unknown>>): void {
    let byCall = this._dispatches.get(run_id);
    if (!byCall) {
      byCall = new Map();
      this._dispatches.set(run_id, byCall);
    }
    let existing = byCall.get(tool_call_id);
    if (!existing) {
      existing = {};
      byCall.set(tool_call_id, existing);
    }
    Object.assign(existing, record);
  }

  pending_dispatches(run_id: string): Record<string, DispatchRecord> {
    const byCall = this._dispatches.get(run_id);
    if (!byCall) {
      return {};
    }
    const out: Record<string, DispatchRecord> = {};
    for (const [k, v] of byCall.entries()) {
      out[k] = { ...v };
    }
    return out;
  }

  clear_dispatches(run_id: string): void {
    this._dispatches.delete(run_id);
  }
}
