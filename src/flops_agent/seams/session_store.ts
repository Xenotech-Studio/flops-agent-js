/**
 * Session-persistence seam for the framework.
 *
 * Mirror of Python `flops_agent/seams/session_store.py`.
 */

export interface SessionStore {
  load(owner_id: string, session_id: string): Record<string, unknown> | null;
  save(
    owner_id: string,
    session_id: string,
    session: Record<string, unknown>,
    options?: { unchanged_prefix_len?: number | null },
  ): void;
  merge_meta(session: Record<string, unknown>, owner_id: string, session_id: string): void;
}
