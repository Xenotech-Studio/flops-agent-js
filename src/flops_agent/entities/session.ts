/**
 * Session data and operations over its own history.
 *
 * Mirror of Python `flops_agent/entities/session.py`.
 */

export type MessageDict = Record<string, unknown>;

export class MessageNotFound extends Error {
  override readonly name = "MessageNotFound";

  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface TruncationNeedsConsentOptions {
  message_id: string;
  dropped: number;
  dropped_user_messages: number;
  total: number;
}

export class TruncationNeedsConsent extends Error {
  override readonly name = "TruncationNeedsConsent";
  readonly message_id: string;
  readonly dropped: number;
  readonly dropped_user_messages: number;
  readonly total: number;

  constructor(options: TruncationNeedsConsentOptions) {
    super(
      `truncating at ${JSON.stringify(options.message_id)} removes ${options.dropped} messages, including ` +
        `${options.dropped_user_messages} user messages, out of ${options.total}; retry with consent=True`,
    );
    this.message_id = options.message_id;
    this.dropped = options.dropped;
    this.dropped_user_messages = options.dropped_user_messages;
    this.total = options.total;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface SessionOptions {
  owner_id?: string;
  messages?: MessageDict[] | null;
  meta?: Record<string, unknown> | null;
  guard_user_message_loss?: boolean;
}

export class Session {
  external_id_field: string = "external_id";
  system_marker_field: string = "is_system";
  title_field: string = "title";
  active_run_field: string = "active_run_id";
  active_run_started_field: string = "active_run_started_at";
  suspended_field: string = "pending_interaction";
  opened_packages_field: string = "opened_packages";
  overlay_packages_field: string = "package_overlays";

  static open_package_action_name: string | null = null;
  static close_package_action_name: string | null = null;

  session_id: string;
  owner_id: string;
  messages: MessageDict[];
  meta: Record<string, unknown>;
  guard_user_message_loss: boolean;
  private _renamed: boolean = false;

  constructor(session_id: string, options: SessionOptions = {}) {
    this.session_id = session_id;
    this.owner_id = options.owner_id ?? "";
    this.messages = options.messages != null ? options.messages : [];
    this.meta = options.meta ? options.meta : {};
    this.guard_user_message_loss = options.guard_user_message_loss ?? false;
  }

  // Queries.

  message_id(message: MessageDict): string | null {
    const value = message[this.external_id_field];
    return value ? String(value) : null;
  }

  get_message(message_id: string): MessageDict | null {
    if (!message_id) {
      return null;
    }
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m && this.message_id(m) === message_id) {
        return m;
      }
    }
    return null;
  }

  contains_message(message_id: string): boolean {
    return this.get_message(message_id) !== null;
  }

  index_of(message_id: string): number {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m && this.message_id(m) === message_id) {
        return i;
      }
    }
    throw new MessageNotFound(`message ${JSON.stringify(message_id)} not in session ${JSON.stringify(this.session_id)}`);
  }

  get last(): MessageDict | null {
    return this.messages.length > 0 ? this.messages[this.messages.length - 1]! : null;
  }

  get ends_with_open_reply(): boolean {
    let i = this.messages.length - 1;
    while (i >= 0 && this.is_companion(this.messages[i]!)) {
      i -= 1;
    }
    const m = i >= 0 ? this.messages[i] : null;
    const tc = m ? m["tool_calls"] : null;
    const hasToolCalls = Array.isArray(tc) ? tc.length > 0 : Boolean(tc);
    return Boolean(
      m !== null &&
        typeof m === "object" &&
        !Array.isArray(m) &&
        m["role"] === "assistant" &&
        !hasToolCalls,
    );
  }

  // History operations addressed by message id.

  is_companion(message: MessageDict): boolean {
    return message["role"] === "user" && Boolean(message[this.system_marker_field]);
  }

  user_turns(): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.messages.length; i++) {
      if (this.is_user_turn(this.messages[i]!)) {
        out.push(i);
      }
    }
    return out;
  }

  is_user_turn(message: MessageDict): boolean {
    return message["role"] === "user" && !message[this.system_marker_field];
  }

  protected _count_user_turns_from(idx: number): number {
    let count = 0;
    for (let i = idx; i < this.messages.length; i++) {
      if (this.is_user_turn(this.messages[i]!)) {
        count += 1;
      }
    }
    return count;
  }

  protected _truncate(idx: number, message_id: string, consent: boolean): number {
    const total = this.messages.length;
    const dropped = Math.max(0, total - idx);
    const user_loss = dropped > 0 ? this._count_user_turns_from(idx) : 0;
    if (user_loss && !consent && this.guard_user_message_loss) {
      throw new TruncationNeedsConsent({
        message_id,
        dropped,
        dropped_user_messages: user_loss,
        total,
      });
    }
    this.messages.splice(idx);
    return dropped;
  }

  truncate_after(message_id: string, options?: { consent?: boolean }): number {
    let idx = this.index_of(message_id);
    while (idx + 1 < this.messages.length && this.is_companion(this.messages[idx + 1]!)) {
      idx += 1;
    }
    return this._truncate(idx + 1, message_id, options?.consent ?? false);
  }

  truncate_before(message_id: string, options?: { consent?: boolean }): number {
    return this._truncate(this.index_of(message_id), message_id, options?.consent ?? false);
  }

  // Title.

  get title(): string {
    return String((this.meta ?? {})[this.title_field] ?? "");
  }

  set title(value: string) {
    if (!this.meta) {
      this.meta = {};
    }
    this.meta[this.title_field] = value;
    this._renamed = true;
  }

  get pending_interaction(): Record<string, unknown> | null {
    const raw = (this.meta ?? {})[this.suspended_field];
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length > 0) {
      return raw as Record<string, unknown>;
    }
    return null;
  }

  clear_pending_interaction(): void {
    if (this.meta) {
      delete this.meta[this.suspended_field];
    }
  }

  truncate_tool_calls_after(tool_call_id: string): number | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i]!;
      const calls = msg["tool_calls"];
      if (msg["role"] !== "assistant" || !Array.isArray(calls)) {
        continue;
      }
      for (let k = 0; k < calls.length; k++) {
        const tc = calls[k];
        if (tc && typeof tc === "object" && String((tc as Record<string, unknown>)["id"] ?? "") === tool_call_id) {
          if (k + 1 < calls.length) {
            msg["tool_calls"] = calls.slice(0, k + 1);
            return i;
          }
          return null;
        }
      }
    }
    return null;
  }

  find_tool_call(tool_call_id: string): [number, MessageDict] | null {
    if (!tool_call_id) {
      return null;
    }
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i]!;
      const calls = msg["tool_calls"];
      if (msg["role"] === "assistant" && Array.isArray(calls)) {
        for (const tc of calls) {
          if (tc && typeof tc === "object" && String((tc as Record<string, unknown>)["id"] ?? "") === tool_call_id) {
            return [i, msg];
          }
        }
      }
    }
    return null;
  }

  has_tool_call(tool_call_id: string): boolean {
    return this.find_tool_call(tool_call_id) !== null;
  }

  has_tool_result(tool_call_id: string): boolean {
    if (!tool_call_id) {
      return false;
    }
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i]!;
      if (msg["role"] === "tool" && String(msg["tool_call_id"] ?? "") === tool_call_id) {
        return true;
      }
    }
    return false;
  }

  has_any_tool_activity(): boolean {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg && typeof msg === "object") {
        const tc = msg["tool_calls"];
        const hasTc = Array.isArray(tc) ? tc.length > 0 : Boolean(tc);
        if (msg["role"] === "tool" || hasTc) {
          return true;
        }
      }
    }
    return false;
  }

  get opened_packages(): string[] {
    const raw = (this.meta ?? {})[this.opened_packages_field];
    if (!Array.isArray(raw)) {
      return [];
    }
    const out: string[] = [];
    for (const p of raw) {
      const ps = typeof p === "string" ? p.trim() : "";
      if (ps && ps.startsWith("/tools/") && ps !== "/tools") {
        out.push(ps);
      }
    }
    return out;
  }

  get overlay_packages(): string[] {
    const raw = (this.meta ?? {})[this.overlay_packages_field];
    if (!Array.isArray(raw)) {
      return [];
    }
    const out: string[] = [];
    for (const p of raw) {
      const ps = typeof p === "string" ? p.trim() : "";
      if (ps && ps.startsWith("/tools/") && ps !== "/tools") {
        out.push(ps);
      }
    }
    return out;
  }

  get effective_packages(): string[] {
    const out: string[] = [];
    for (const p of [...this.opened_packages, ...this.overlay_packages]) {
      if (!out.includes(p)) {
        out.push(p);
      }
    }
    return out;
  }

  set_opened_packages(paths: string[]): void {
    if (!this.meta) {
      this.meta = {};
    }
    this.meta[this.opened_packages_field] = [...paths];
  }

  static opened_packages_from_history(
    messages: ReadonlyArray<MessageDict>,
    options?: { open_action_name?: string | null; close_action_name?: string | null },
  ): string[] {
    const open_action = options?.open_action_name || this.open_package_action_name;
    const close_action = options?.close_action_name || this.close_package_action_name;
    if (!open_action || !close_action) {
      return [];
    }
    const opened = new Set<string>();
    for (const msg of messages) {
      if (msg["role"] !== "assistant") {
        continue;
      }
      const rawCalls = msg["tool_calls"];
      if (!Array.isArray(rawCalls)) {
        continue;
      }
      for (const tc_raw of rawCalls) {
        if (!tc_raw || typeof tc_raw !== "object" || Array.isArray(tc_raw)) {
          continue;
        }
        const tc = tc_raw as Record<string, unknown>;
        const func = (tc["function"] && typeof tc["function"] === "object"
          ? tc["function"]
          : {}) as Record<string, unknown>;
        const name = String(func["name"] ?? "");
        if (name !== open_action && name !== close_action) {
          continue;
        }
        const args_raw = func["arguments"];
        let args: Record<string, unknown>;
        if (args_raw && typeof args_raw === "object" && !Array.isArray(args_raw)) {
          args = args_raw as Record<string, unknown>;
        } else {
          try {
            const parsed = typeof args_raw === "string" && args_raw ? JSON.parse(args_raw) : {};
            args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
          } catch {
            args = {};
          }
        }
        let paths_raw = args["package_paths"];
        if (typeof paths_raw === "string") {
          paths_raw = [paths_raw];
        }
        if (!Array.isArray(paths_raw)) {
          continue;
        }
        for (const p of paths_raw) {
          const ps = typeof p === "string" ? p.trim() : "";
          if (!ps || ps === "/tools") {
            continue;
          }
          if (name === open_action) {
            if (ps.startsWith("/tools/")) {
              opened.add(ps);
            }
          } else {
            opened.delete(ps);
          }
        }
      }
    }
    return [...opened].sort();
  }

  get renamed(): boolean {
    return this._renamed;
  }

  take_renamed(): string | null {
    if (!this._renamed) {
      return null;
    }
    this._renamed = false;
    return this.title;
  }

  derive_title(message: MessageDict): string {
    const content = message["content"];
    return typeof content === "string" ? content.slice(0, 50) : "";
  }

  last_user_turn_index(): number | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.is_user_turn(this.messages[i]!)) {
        return i;
      }
    }
    return null;
  }

  rewind_to_user_turn(index: number, options?: { consent?: boolean }): number {
    let target: number;
    if (index === -1) {
      const last = this.last_user_turn_index();
      if (last === null) {
        throw new MessageNotFound("user turn #-1 not found (have 0)");
      }
      target = last;
    } else {
      const turns = this.user_turns();
      if (turns.length === 0 || index < -turns.length || index >= turns.length) {
        throw new MessageNotFound(`user turn #${index} not found (have ${turns.length})`);
      }
      const norm = index < 0 ? turns.length + index : index;
      target = turns[norm]!;
    }
    let keep = target;
    while (keep + 1 < this.messages.length && this.is_companion(this.messages[keep + 1]!)) {
      keep += 1;
    }
    const anchor_id = this.message_id(this.messages[target]!) || `user_turn[${index}]`;
    return this._truncate(keep + 1, anchor_id, options?.consent ?? false);
  }

  private _is_first_user_turn(): boolean {
    let seen = 0;
    for (const m of this.messages) {
      if (this.is_user_turn(m)) {
        seen += 1;
        if (seen > 1) {
          return false;
        }
      }
    }
    return seen === 1;
  }

  append(message: MessageDict): MessageDict {
    this.messages.push(message);
    if (this.is_user_turn(message) && this._is_first_user_turn()) {
      const derived = this.derive_title(message);
      if (derived) {
        this.title = derived;
      }
    }
    return message;
  }

  get length(): number {
    return this.messages.length;
  }

  toString(): string {
    const tail = this.ends_with_open_reply ? " open_reply" : "";
    return `<Session ${this.session_id} owner=${JSON.stringify(this.owner_id)} messages=${this.messages.length}${tail}>`;
  }
}
