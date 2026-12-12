/**
 * CompactionStore — persistence protocol for compaction records.
 *
 * Mirror of Python `flops_agent/seams/compaction_store.py`.
 */

export interface CompactionRecordOptions {
  id: string;
  covers_exclusive_end: number;
  summary_text: string;
  created_at?: unknown;
  supersedes?: string | null;
}

export class CompactionRecord {
  id: string;
  covers_exclusive_end: number;
  summary_text: string;
  created_at: unknown;
  supersedes: string | null;

  constructor(
    idOrOptions: string | CompactionRecordOptions,
    covers_exclusive_end?: number,
    summary_text?: string,
    created_at: unknown = null,
    supersedes: string | null = null,
  ) {
    if (typeof idOrOptions === "object" && idOrOptions !== null) {
      this.id = idOrOptions.id;
      this.covers_exclusive_end = idOrOptions.covers_exclusive_end;
      this.summary_text = idOrOptions.summary_text;
      this.created_at = idOrOptions.created_at ?? null;
      this.supersedes = idOrOptions.supersedes ?? null;
    } else {
      this.id = idOrOptions;
      this.covers_exclusive_end = covers_exclusive_end ?? 0;
      this.summary_text = summary_text ?? "";
      this.created_at = created_at;
      this.supersedes = supersedes;
    }
  }
}

export interface ContextGenerationStore {
  load(user_id: string, conversation_id: string): [Record<string, unknown> | null, CompactionRecord | null];
  compare_and_swap(
    user_id: string,
    conversation_id: string,
    expected_projection_id: string | null,
    state: Record<string, unknown>,
    record?: CompactionRecord | null,
  ): boolean;
}

export interface CompactionStore {
  list_compactions(session_id: string, options?: { owner_id?: string }): CompactionRecord[];
  get_active(session_id: string, options?: { owner_id?: string }): CompactionRecord | null;
  append_and_activate(
    session_id: string,
    record: CompactionRecord,
    options?: { prune_above_exclusive_end?: number | null; owner_id?: string },
  ): boolean;
  set_active(session_id: string, record_id: string | null, options?: { owner_id?: string }): void;
  prune_above(session_id: string, cap_exclusive_end: number, options?: { owner_id?: string }): boolean;
}

export class InMemoryCompactionStore implements CompactionStore {
  private _archive = new Map<string, Map<string, CompactionRecord>>();
  private _active = new Map<string, string | null>();

  list_compactions(session_id: string, _options?: { owner_id?: string }): CompactionRecord[] {
    const bucket = this._archive.get(session_id);
    return bucket ? Array.from(bucket.values()) : [];
  }

  get_active(session_id: string, _options?: { owner_id?: string }): CompactionRecord | null {
    const rid = this._active.get(session_id);
    if (rid == null) {
      return null;
    }
    return this._archive.get(session_id)?.get(rid) ?? null;
  }

  append_and_activate(
    session_id: string,
    record: CompactionRecord,
    options?: { prune_above_exclusive_end?: number | null; owner_id?: string },
  ): boolean {
    let bucket = this._archive.get(session_id);
    if (!bucket) {
      bucket = new Map();
      this._archive.set(session_id, bucket);
    }
    bucket.set(record.id, record);
    this._active.set(session_id, record.id);
    if (options?.prune_above_exclusive_end != null) {
      this.prune_above(session_id, options.prune_above_exclusive_end, { owner_id: options.owner_id });
    }
    return true;
  }

  set_active(session_id: string, record_id: string | null, _options?: { owner_id?: string }): void {
    this._active.set(session_id, record_id);
  }

  prune_above(session_id: string, cap_exclusive_end: number, _options?: { owner_id?: string }): boolean {
    const bucket = this._archive.get(session_id);
    if (!bucket || bucket.size === 0) {
      return false;
    }
    const drop: string[] = [];
    for (const [rid, r] of bucket.entries()) {
      if (r.covers_exclusive_end > cap_exclusive_end) {
        drop.push(rid);
      }
    }
    for (const rid of drop) {
      bucket.delete(rid);
    }
    return drop.length > 0;
  }
}
