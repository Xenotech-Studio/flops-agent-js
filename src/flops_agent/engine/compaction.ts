/**
 * Read-time projection/trimming of conversation history + compaction (summarization) mechanism.
 *
 * Mirror of Python `flops_agent/engine/compaction.py`.
 */
import type { MessageDict } from "../entities/session.js";
import type { CompactionRecord } from "../seams/compaction_store.js";

export type FormatMetadata = (meta: Record<string, unknown>) => string;

// ---------------------------------------------------------------------------
// Content-parsing primitives (config-free)
// ---------------------------------------------------------------------------

export function is_image_block(b: unknown): boolean {
  if (b === null || typeof b !== "object" || Array.isArray(b)) {
    return false;
  }
  const obj = b as Record<string, unknown>;
  return obj["type"] === "image" || obj["type"] === "image_url" || "image_url" in obj;
}

export function content_text_and_image_count(content: unknown): [string, number] {
  if (content === null || content === undefined) {
    return ["", 0];
  }
  if (typeof content === "string") {
    return [content, 0];
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    let imgs = 0;
    for (const b of content) {
      if (b !== null && typeof b === "object" && !Array.isArray(b)) {
        const obj = b as Record<string, unknown>;
        if (is_image_block(obj)) {
          imgs += 1;
        } else if (typeof obj["text"] === "string") {
          parts.push(obj["text"]);
        }
      } else if (typeof b === "string") {
        parts.push(b);
      }
    }
    return [parts.join("\n"), imgs];
  }
  return [String(content), 0];
}

export function text_from_content(content: unknown, max_chars: number = 8000): string {
  let s: string;
  if (content === null || content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    s = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block === null || typeof block !== "object" || Array.isArray(block)) {
        continue;
      }
      const obj = block as Record<string, unknown>;
      if (obj["type"] === "text" && typeof obj["text"] === "string") {
        parts.push(obj["text"]);
      }
    }
    s = parts.join("\n");
  } else {
    s = String(content);
  }
  if (s.length > max_chars) {
    return s.slice(0, max_chars) + `\n...[truncated ${s.length - max_chars} chars]`;
  }
  return s;
}

const _MIDDLE_OMIT_MARKER = "\n...[middle omitted {n} chars · full content retained server-side]...\n";

export function middle_omit_trim(s: string, max_chars: number): string {
  if (!s || max_chars <= 0 || s.length <= max_chars) {
    return s;
  }
  const marker_room = _MIDDLE_OMIT_MARKER.replace("{n}", String(s.length)).length + 8;
  const budget = max_chars - marker_room;
  if (budget < 64) {
    return s.slice(0, max_chars) + `\n...[truncated ${s.length - max_chars} chars · full content retained server-side]`;
  }
  const h = Math.floor(budget / 2);
  const t = budget - h;
  const omitted = s.length - h - t;
  return s.slice(0, h) + _MIDDLE_OMIT_MARKER.replace("{n}", String(omitted)) + s.slice(s.length - t);
}

export function adjust_tail_start_for_tool_protocol(
  messages: ReadonlyArray<MessageDict>,
  start_idx: number,
): number {
  const n = messages.length;
  if (start_idx <= 0 || start_idx >= n) {
    return start_idx;
  }
  if (messages[start_idx]?.["role"] !== "tool") {
    return start_idx;
  }
  let j = start_idx - 1;
  while (j >= 0 && messages[j]?.["role"] === "tool") {
    j -= 1;
  }
  const anchor = j >= 0 ? messages[j] : null;
  const tc = anchor ? anchor["tool_calls"] : null;
  const hasTc = Array.isArray(tc) ? tc.length > 0 : Boolean(tc);
  if (j >= 0 && anchor?.["role"] === "assistant" && hasTc) {
    return j;
  }
  let k = start_idx;
  while (k < n && messages[k]?.["role"] === "tool") {
    k += 1;
  }
  return k;
}

const _CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/g;

function _identity<T>(x: T): T {
  return x;
}

const _TOOL_STUB_TEMPLATE = "[old tool result elided · ~{n} chars · re-run the tool to retrieve the full output]";
const _IMAGE_STUB_TEXT = "[old image elided to save context · only the most recent images are kept inline]";
const _METADATA_LINE_PREFIX = "Message metadata (not user speech): ";

export interface ProjectionConfigOptions {
  cjk_chars_per_token?: number;
  latin_chars_per_token?: number;
  image_tokens?: number;
  safety_margin?: number;
  global_calibration?: number;
  tool_soft_trim_enabled?: boolean;
  tool_soft_trim_max_chars?: number;
  tool_soft_trim_head_chars?: number;
  tool_soft_trim_tail_chars?: number;
  tool_soft_trim_exempt_names?: ReadonlySet<string> | Iterable<string>;
  proj_recency_grading_enabled?: boolean;
  proj_recent_tool_full_count?: number;
  proj_recent_tool_full_max_chars?: number;
  proj_tool_stub_after_count?: number;
  proj_tool_stub_min_chars?: number;
  proj_recent_image_keep?: number;
  user_msg_soft_trim_enabled?: boolean;
  user_msg_soft_trim_max_chars?: number;
  user_latest_msg_min_chars?: number;
  user_msg_soft_trim_exempt_meta?: boolean;
  user_soft_trim_exempt_field?: string;
  user_soft_trim_exempt_predicate?: ((msg: MessageDict) => boolean) | null;
  toolcall_args_soft_trim_enabled?: boolean;
  toolcall_args_soft_trim_max_chars?: number;
  sanitize_tool_content?: (x: unknown) => unknown;
  sanitize_tool_text?: (x: string) => string;
}

export class ProjectionConfig {
  cjk_chars_per_token: number;
  latin_chars_per_token: number;
  image_tokens: number;
  safety_margin: number;
  global_calibration: number;

  tool_soft_trim_enabled: boolean;
  tool_soft_trim_max_chars: number;
  tool_soft_trim_head_chars: number;
  tool_soft_trim_tail_chars: number;
  tool_soft_trim_exempt_names: ReadonlySet<string>;

  proj_recency_grading_enabled: boolean;
  proj_recent_tool_full_count: number;
  proj_recent_tool_full_max_chars: number;
  proj_tool_stub_after_count: number;
  proj_tool_stub_min_chars: number;
  proj_recent_image_keep: number;

  user_msg_soft_trim_enabled: boolean;
  user_msg_soft_trim_max_chars: number;
  user_latest_msg_min_chars: number;
  user_msg_soft_trim_exempt_meta: boolean;
  user_soft_trim_exempt_field: string;
  user_soft_trim_exempt_predicate: ((msg: MessageDict) => boolean) | null;
  toolcall_args_soft_trim_enabled: boolean;
  toolcall_args_soft_trim_max_chars: number;

  sanitize_tool_content: (x: unknown) => unknown;
  sanitize_tool_text: (x: string) => string;

  constructor(options: ProjectionConfigOptions = {}) {
    this.cjk_chars_per_token = options.cjk_chars_per_token ?? 1.5;
    this.latin_chars_per_token = options.latin_chars_per_token ?? 4.0;
    this.image_tokens = options.image_tokens ?? 1500;
    this.safety_margin = options.safety_margin ?? 1.25;
    this.global_calibration = options.global_calibration ?? 1.0;

    this.tool_soft_trim_enabled = options.tool_soft_trim_enabled ?? true;
    this.tool_soft_trim_max_chars = options.tool_soft_trim_max_chars ?? 4000;
    this.tool_soft_trim_head_chars = options.tool_soft_trim_head_chars ?? 1500;
    this.tool_soft_trim_tail_chars = options.tool_soft_trim_tail_chars ?? 1500;
    this.tool_soft_trim_exempt_names = new Set(options.tool_soft_trim_exempt_names ?? []);

    this.proj_recency_grading_enabled = options.proj_recency_grading_enabled ?? true;
    this.proj_recent_tool_full_count = options.proj_recent_tool_full_count ?? 3;
    this.proj_recent_tool_full_max_chars = options.proj_recent_tool_full_max_chars ?? 16_000;
    this.proj_tool_stub_after_count = options.proj_tool_stub_after_count ?? 24;
    this.proj_tool_stub_min_chars = options.proj_tool_stub_min_chars ?? 400;
    this.proj_recent_image_keep = options.proj_recent_image_keep ?? 2;

    this.user_msg_soft_trim_enabled = options.user_msg_soft_trim_enabled ?? true;
    this.user_msg_soft_trim_max_chars = options.user_msg_soft_trim_max_chars ?? 600;
    this.user_latest_msg_min_chars = options.user_latest_msg_min_chars ?? 4_000;
    this.user_msg_soft_trim_exempt_meta = options.user_msg_soft_trim_exempt_meta ?? true;
    this.user_soft_trim_exempt_field = options.user_soft_trim_exempt_field ?? "isMeta";
    this.user_soft_trim_exempt_predicate = options.user_soft_trim_exempt_predicate ?? null;
    this.toolcall_args_soft_trim_enabled = options.toolcall_args_soft_trim_enabled ?? true;
    this.toolcall_args_soft_trim_max_chars = options.toolcall_args_soft_trim_max_chars ?? 4_000;

    this.sanitize_tool_content = options.sanitize_tool_content ?? _identity;
    this.sanitize_tool_text = options.sanitize_tool_text ?? _identity;
  }

  estimate_tokens(text: string): number {
    if (!text) {
      return 0;
    }
    const n = text.length;
    const other = text.replace(_CJK_RE, "").length;
    const cjk = n - other;
    const raw = cjk / this.cjk_chars_per_token + other / this.latin_chars_per_token;
    return Math.ceil(raw * this.safety_margin * this.global_calibration);
  }

  weigh_text(s: string, unit: string): number {
    if (!s) {
      return 0;
    }
    return unit === "token" ? this.estimate_tokens(s) : s.length;
  }

  image_weight(img_count: number, unit: string): number {
    if (unit !== "token" || img_count <= 0) {
      return 0;
    }
    return img_count * this.image_tokens;
  }

  approx_tokens_from_chars(chars: number): number {
    const c = Math.max(0, Math.trunc(chars));
    if (c === 0) {
      return 0;
    }
    return Math.ceil((c / this.latin_chars_per_token) * this.safety_margin * this.global_calibration);
  }

  tool_content_to_raw_str(content: unknown): string {
    if (content === null || content === undefined) {
      return "";
    }
    if (typeof content === "string") {
      return this.sanitize_tool_text(content);
    }
    try {
      const json = JSON.stringify(this.sanitize_tool_content(content));
      return json !== undefined ? json : String(content);
    } catch {
      return String(content);
    }
  }

  soft_trim_tool_text(
    s: string,
    options?: { tool_name?: string | null; max_chars_override?: number | null },
  ): string {
    const tool_name = options?.tool_name ?? null;
    const max_chars_override = options?.max_chars_override ?? null;
    if (tool_name && this.tool_soft_trim_exempt_names.has(tool_name)) {
      return s || "";
    }
    if (!this.tool_soft_trim_enabled || !s) {
      return s;
    }
    let max_c: number;
    let head_n: number;
    let tail_n: number;
    if (max_chars_override !== null && max_chars_override > 0) {
      max_c = max_chars_override;
      head_n = max_c;
      tail_n = max_c;
    } else {
      max_c = this.tool_soft_trim_max_chars;
      head_n = this.tool_soft_trim_head_chars;
      tail_n = this.tool_soft_trim_tail_chars;
    }
    if (s.length <= max_c) {
      return s;
    }
    const marker = "\n...[middle omitted {n} chars — re-run the tool for the full result]...\n";
    const marker_room = marker.replace("{n}", "0").length + 32;
    const budget = max_c - marker_room;
    if (budget < 64) {
      return s.slice(0, max_c) + `\n...[truncated ${s.length - max_c} chars — re-run the tool for full output]`;
    }
    const h = Math.min(head_n, Math.floor(budget / 2));
    const t = Math.min(tail_n, budget - h);
    if (h + t === 0 || h + t >= s.length) {
      return s.slice(0, max_c) + `\n...[truncated ${s.length - max_c} chars — re-run the tool for full output]`;
    }
    const omitted = s.length - h - t;
    const mid = marker.replace("{n}", String(omitted));
    return s.slice(0, h) + mid + s.slice(s.length - t);
  }

  tool_content_to_trimmed_str(content: unknown, options?: { tool_name?: string | null }): string {
    return this.soft_trim_tool_text(this.tool_content_to_raw_str(content), options);
  }

  compute_tool_tiers(
    messages: ReadonlyArray<MessageDict>,
    options?: { start?: number; end?: number | null },
  ): Map<number, string> {
    if (!this.proj_recency_grading_enabled) {
      return new Map();
    }
    const full_n = this.proj_recent_tool_full_count;
    const stub_after = this.proj_tool_stub_after_count;
    const tiers = new Map<number, string>();
    let seen = 0;
    const lo = Math.max(0, Math.trunc(options?.start ?? 0));
    const hi = options?.end == null ? messages.length : Math.min(Math.trunc(options.end), messages.length);
    for (let i = hi - 1; i >= lo; i--) {
      const m = messages[i];
      if (!m || typeof m !== "object" || m["role"] !== "tool") {
        continue;
      }
      if (seen < full_n) {
        tiers.set(i, "full");
      } else if (stub_after > 0 && seen >= stub_after) {
        tiers.set(i, "stub");
      } else {
        tiers.set(i, "std");
      }
      seen += 1;
    }
    return tiers;
  }

  tool_text_for_tier(
    content: unknown,
    tier: string | null | undefined,
    options?: { tool_name?: string | null },
  ): string {
    const tool_name = options?.tool_name ?? null;
    if (tool_name && this.tool_soft_trim_exempt_names.has(tool_name)) {
      return this.tool_content_to_raw_str(content);
    }
    if (tier === "stub") {
      const raw = this.tool_content_to_raw_str(content);
      if (raw.length <= this.proj_tool_stub_min_chars) {
        return this.tool_content_to_trimmed_str(content, { tool_name });
      }
      return _TOOL_STUB_TEMPLATE.replace("{n}", String(raw.length));
    }
    if (tier === "full") {
      return this.soft_trim_tool_text(this.tool_content_to_raw_str(content), {
        tool_name,
        max_chars_override: this.proj_recent_tool_full_max_chars,
      });
    }
    return this.tool_content_to_trimmed_str(content, { tool_name });
  }

  user_soft_trim_exempt(msg: MessageDict): boolean {
    if (!this.user_msg_soft_trim_exempt_meta) {
      return false;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return false;
    }
    if (this.user_soft_trim_exempt_predicate !== null) {
      return Boolean(this.user_soft_trim_exempt_predicate(msg));
    }
    const field =
      typeof this.user_soft_trim_exempt_field === "string"
        ? this.user_soft_trim_exempt_field.trim()
        : "";
    if (!field) {
      return false;
    }
    return Boolean(msg[field]);
  }

  trim_user_content(content: unknown, max_chars: number): unknown {
    if (!this.user_msg_soft_trim_enabled || max_chars <= 0 || content === null || content === undefined) {
      return content;
    }
    if (typeof content === "string") {
      return middle_omit_trim(content, max_chars);
    }
    if (Array.isArray(content)) {
      return content.map((b) => {
        if (!b || typeof b !== "object" || Array.isArray(b)) {
          return b;
        }
        const obj = b as Record<string, unknown>;
        if (obj["type"] === "text" && typeof obj["text"] === "string") {
          return { ...obj, text: middle_omit_trim(obj["text"], max_chars) };
        }
        return b;
      });
    }
    return content;
  }

  trim_tool_calls_args(tool_calls: unknown, max_chars: number): unknown {
    if (!this.toolcall_args_soft_trim_enabled || max_chars <= 0 || !Array.isArray(tool_calls)) {
      return tool_calls;
    }
    let changed = false;
    const out = tool_calls.map((tc) => {
      if (!tc || typeof tc !== "object" || Array.isArray(tc)) {
        return tc;
      }
      const tcObj = tc as Record<string, unknown>;
      const fn = tcObj["function"];
      if (!fn || typeof fn !== "object" || Array.isArray(fn)) {
        return tc;
      }
      const fnObj = fn as Record<string, unknown>;
      const args = fnObj["arguments"];
      if (typeof args === "string" && args.length > max_chars) {
        changed = true;
        return { ...tcObj, function: { ...fnObj, arguments: middle_omit_trim(args, max_chars) } };
      }
      return tc;
    });
    return changed ? out : tool_calls;
  }

  apply_image_recency_policy(llm_msgs: MessageDict[], keep?: number | null): MessageDict[] {
    const k = keep == null ? this.proj_recent_image_keep : keep;
    if (k < 0) {
      return llm_msgs;
    }
    const positions: Array<[number, number]> = [];
    for (let mi = 0; mi < llm_msgs.length; mi++) {
      const c = llm_msgs[mi]?.["content"];
      if (Array.isArray(c)) {
        for (let bj = 0; bj < c.length; bj++) {
          if (is_image_block(c[bj])) {
            positions.push([mi, bj]);
          }
        }
      }
    }
    if (positions.length <= k) {
      return llm_msgs;
    }
    const toDrop = k > 0 ? positions.slice(0, positions.length - k) : positions;
    const dropSet = new Set(toDrop.map(([mi, bj]) => `${mi}:${bj}`));
    return llm_msgs.map((m, mi) => {
      const c = m["content"];
      if (!Array.isArray(c)) {
        return m;
      }
      let touched = false;
      const new_c = c.map((b, bj) => {
        if (dropSet.has(`${mi}:${bj}`)) {
          touched = true;
          return { type: "text", text: _IMAGE_STUB_TEXT };
        }
        return b;
      });
      return touched ? { ...m, content: new_c } : m;
    });
  }

  assistant_projection_char_weight(m: MessageDict, options?: { unit?: string }): number {
    const unit = options?.unit ?? "char";
    const [text, imgs] = content_text_and_image_count(m["content"]);
    let w = this.weigh_text(text, unit) + this.image_weight(imgs, unit);
    for (const reasoning_key of ["reasoning_content", "thinking", "reasoning"]) {
      const reasoning = m[reasoning_key];
      if (typeof reasoning === "string" && reasoning.trim()) {
        w += this.weigh_text(reasoning, unit);
        break;
      }
    }
    const tcs = m["tool_calls"];
    if (!Array.isArray(tcs)) {
      return w;
    }
    for (const tc of tcs) {
      if (!tc || typeof tc !== "object" || Array.isArray(tc)) {
        continue;
      }
      const fn = (tc as Record<string, unknown>)["function"];
      const fnObj = fn && typeof fn === "object" && !Array.isArray(fn) ? (fn as Record<string, unknown>) : {};
      const args = fnObj["arguments"];
      let arg_s = typeof args === "string" ? args : args != null ? JSON.stringify(args) : "";
      if (this.toolcall_args_soft_trim_enabled) {
        arg_s = middle_omit_trim(arg_s, this.toolcall_args_soft_trim_max_chars);
      }
      w += this.weigh_text(arg_s, unit);
    }
    return w;
  }

  projection_char_weight(
    msg: MessageDict,
    format_metadata: FormatMetadata,
    options?: { tier?: string | null; unit?: string; user_max_chars?: number | null },
  ): number {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return 0;
    }
    const unit = options?.unit ?? "char";
    const role = String(msg["role"] ?? "");
    if (role === "user") {
      let content = msg["content"];
      if (this.user_msg_soft_trim_enabled && !this.user_soft_trim_exempt(msg)) {
        const budget = options?.user_max_chars ?? this.user_msg_soft_trim_max_chars;
        content = this.trim_user_content(content, budget);
      }
      const [text, imgs] = content_text_and_image_count(content);
      let w = this.weigh_text(text, unit) + this.image_weight(imgs, unit);
      const meta = msg["metadata"];
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        const ms = format_metadata(meta as Record<string, unknown>).trim();
        if (ms) {
          w += this.weigh_text(_METADATA_LINE_PREFIX + ms, unit);
        }
      }
      return w;
    }
    if (role === "assistant") {
      return this.assistant_projection_char_weight(msg, { unit });
    }
    if (role === "tool") {
      return this.weigh_text(this.tool_text_for_tier(msg["content"], options?.tier), unit);
    }
    const [text, imgs] = content_text_and_image_count(msg["content"]);
    return this.weigh_text(text, unit) + this.image_weight(imgs, unit);
  }

  suffix_l1_totals(
    messages: ReadonlyArray<MessageDict>,
    format_metadata: FormatMetadata,
    options?: { tool_tiers?: Map<number, string> | null; unit?: string },
  ): number[] {
    const unit = options?.unit ?? "char";
    const tool_tiers = options?.tool_tiers ?? this.compute_tool_tiers(messages);
    const L = messages.length;
    const suffix = new Array<number>(L + 1).fill(0);
    for (let i = L - 1; i >= 0; i--) {
      const m = messages[i];
      const w =
        m && typeof m === "object"
          ? this.projection_char_weight(m, format_metadata, { tier: tool_tiers.get(i), unit })
          : 0;
      suffix[i] = suffix[i + 1]! + w;
    }
    return suffix;
  }

  verbatim_slice_char_count(
    messages: ReadonlyArray<MessageDict>,
    start: number,
    end: number,
    format_metadata: FormatMetadata,
    options?: { tool_tiers?: Map<number, string> | null; unit?: string },
  ): number {
    const unit = options?.unit ?? "char";
    const lo = Math.max(0, start);
    const tool_tiers = options?.tool_tiers ?? this.compute_tool_tiers(messages, { start: lo });
    let total = 0;
    const hi = Math.min(end, messages.length);
    for (let i = lo; i < hi; i++) {
      const m = messages[i];
      if (m && typeof m === "object") {
        total += this.projection_char_weight(m, format_metadata, { tier: tool_tiers.get(i), unit });
      }
    }
    return total;
  }

  latest_user_regime_b_override(
    messages: ReadonlyArray<MessageDict>,
    tail_start: number,
    end: number,
    format_metadata: FormatMetadata,
    options?: {
      tool_tiers?: Map<number, string> | null;
      inj_chars?: number;
      overhead_chars?: number;
      hard_max_chars?: number;
      safety_chars?: number;
    },
  ): [number, number] | null {
    if (!this.user_msg_soft_trim_enabled) {
      return null;
    }
    const n = messages.length;
    const lo = Math.max(0, tail_start);
    const hi = Math.min(end, n);
    let latest: number | null = null;
    for (let i = hi - 1; i >= lo; i--) {
      const m = messages[i];
      if (m && typeof m === "object" && m["role"] === "user") {
        latest = i;
        break;
      }
    }
    if (latest === null) {
      return null;
    }
    let others_c = 0;
    const tool_tiers = options?.tool_tiers ?? null;
    for (let i = lo; i < hi; i++) {
      if (i === latest) {
        continue;
      }
      const m = messages[i];
      if (m && typeof m === "object") {
        const tier = tool_tiers ? tool_tiers.get(i) : null;
        others_c += this.projection_char_weight(m, format_metadata, { tier, unit: "char" });
      }
    }
    const hard_max_chars = options?.hard_max_chars ?? 0;
    const inj_chars = options?.inj_chars ?? 0;
    const overhead_chars = options?.overhead_chars ?? 0;
    const safety_chars = options?.safety_chars ?? 4_000;
    const budget = hard_max_chars - Math.max(0, Math.trunc(inj_chars)) - Math.max(0, Math.trunc(overhead_chars)) - others_c - safety_chars;
    return [latest, Math.max(this.user_latest_msg_min_chars, budget)];
  }

  tail_verbatim_constraints_met(
    messages: ReadonlyArray<MessageDict>,
    tail_start: number,
    format_metadata: FormatMetadata,
    options: {
      min_tail_count: number;
      min_tail_messages: number;
      suffix?: number[] | null;
      tool_tiers?: Map<number, string> | null;
      unit?: string;
    },
  ): boolean {
    const L = messages.length;
    if (tail_start < 0 || tail_start > L) {
      return false;
    }
    if (options.min_tail_count <= 0 && options.min_tail_messages <= 0) {
      return true;
    }
    const unit = options.unit ?? "char";
    const suf =
      options.suffix ??
      this.suffix_l1_totals(messages, format_metadata, { tool_tiers: options.tool_tiers, unit });
    const tail_msgs = L - tail_start;
    if (options.min_tail_messages > 0) {
      const need_m = Math.min(options.min_tail_messages, L);
      if (tail_msgs < need_m) {
        return false;
      }
    }
    if (options.min_tail_count > 0) {
      const whole = suf[0]!;
      const need_c = Math.min(options.min_tail_count, whole);
      if (suf[tail_start]! < need_c) {
        return false;
      }
    }
    return true;
  }

  expand_canonical_to_llm_messages(
    messages: ReadonlyArray<MessageDict>,
    options: {
      start_idx?: number;
      end_idx?: number | null;
      format_metadata: FormatMetadata;
      tool_tiers?: Map<number, string> | null;
      grade?: boolean;
      user_trim_overrides?: Map<number, number> | Record<number, number> | null;
      tool_call_names?: Record<string, string> | null;
    },
  ): MessageDict[] {
    const fmt = options.format_metadata;
    const start_idx = options.start_idx ?? 0;
    const lo = Math.max(0, start_idx);
    const grade = options.grade ?? true;
    const tool_tiers = !grade
      ? new Map<number, string>()
      : (options.tool_tiers ?? this.compute_tool_tiers(messages, { start: lo }));

    const overrides = options.user_trim_overrides;
    const _user_budget = (i: number): number | null => {
      if (!grade || !this.user_msg_soft_trim_enabled) {
        return null;
      }
      if (overrides instanceof Map && overrides.has(i)) {
        return overrides.get(i)!;
      }
      if (overrides && !(overrides instanceof Map) && Object.prototype.hasOwnProperty.call(overrides, i)) {
        return overrides[i]!;
      }
      return this.user_msg_soft_trim_max_chars;
    };

    const end = options.end_idx == null ? messages.length : Math.min(options.end_idx, messages.length);
    const tc_id_to_name: Record<string, string> = options.tool_call_names ? { ...options.tool_call_names } : {};
    if (options.tool_call_names == null) {
      const needed = new Set<string>();
      for (let idx = lo; idx < end; idx++) {
        const m = messages[idx];
        if (m && typeof m === "object" && m["role"] === "tool") {
          const tcid = m["tool_call_id"];
          if (typeof tcid === "string" && tcid) {
            needed.add(tcid);
          }
        }
      }
      const _scan = (hi_excl: number, lo_incl: number): void => {
        for (let i = hi_excl - 1; i >= lo_incl; i--) {
          if (needed.size === 0) break;
          const m = messages[i];
          if (!m || typeof m !== "object" || m["role"] !== "assistant") continue;
          const tcs = m["tool_calls"];
          if (!Array.isArray(tcs)) continue;
          const found: Record<string, string> = {};
          for (const tc of tcs) {
            if (!tc || typeof tc !== "object" || Array.isArray(tc)) continue;
            const tcObj = tc as Record<string, unknown>;
            const tcid = tcObj["id"];
            const fn = tcObj["function"];
            const name =
              fn && typeof fn === "object" && !Array.isArray(fn) ? (fn as Record<string, unknown>)["name"] : null;
            if (typeof tcid === "string" && typeof name === "string") {
              found[tcid] = name;
            }
          }
          for (const [tcid, name] of Object.entries(found)) {
            if (needed.has(tcid)) {
              tc_id_to_name[tcid] = name;
              needed.delete(tcid);
            }
          }
        }
      };
      if (needed.size > 0) {
        _scan(messages.length, lo);
      }
      if (needed.size > 0 && lo > 0) {
        const resolver = (messages as { resolve_tool_names?: (ids: Set<string>, opts: { max_index: number }) => Record<string, string> }).resolve_tool_names;
        if (typeof resolver === "function") {
          const resolved = resolver.call(messages, new Set(needed), { max_index: lo });
          for (const [tcid, name] of Object.entries(resolved)) {
            if (needed.has(tcid)) {
              tc_id_to_name[tcid] = name;
              needed.delete(tcid);
            }
          }
        } else {
          _scan(lo, 0);
        }
      }
    }

    const out: MessageDict[] = [];
    for (let idx = lo; idx < end; idx++) {
      const msg = messages[idx];
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        continue;
      }
      const meta_val = msg["metadata"];
      if (msg["role"] === "user" && meta_val && typeof meta_val === "object" && !Array.isArray(meta_val)) {
        const meta_str = fmt(meta_val as Record<string, unknown>);
        if (meta_str) {
          out.push({ role: "system", content: _METADATA_LINE_PREFIX + meta_str });
        }
        const ub = this.user_soft_trim_exempt(msg) ? null : _user_budget(idx);
        const uc = msg["content"];
        out.push({ role: "user", content: ub !== null ? this.trim_user_content(uc, ub) : uc });
      } else {
        const role = msg["role"];
        let content = msg["content"];
        if (role === "tool") {
          const tcid = msg["tool_call_id"];
          const tname = typeof tcid === "string" ? (tc_id_to_name[tcid] ?? null) : null;
          content = this.tool_text_for_tier(content, tool_tiers.get(idx), { tool_name: tname });
        } else if (role === "user") {
          const ub = this.user_soft_trim_exempt(msg) ? null : _user_budget(idx);
          if (ub !== null) {
            content = this.trim_user_content(content, ub);
          }
        }
        const llm_msg: MessageDict = { role, content };
        if (role === "assistant") {
          for (const rk of ["reasoning_content", "thinking", "reasoning"]) {
            const reasoning = msg[rk];
            if (typeof reasoning === "string" && reasoning.trim()) {
              llm_msg["reasoning_content"] = reasoning;
              break;
            }
          }
        }
        if ("tool_calls" in msg) {
          llm_msg["tool_calls"] = grade
            ? this.trim_tool_calls_args(msg["tool_calls"], this.toolcall_args_soft_trim_max_chars)
            : msg["tool_calls"];
        }
        if ("tool_call_id" in msg) {
          llm_msg["tool_call_id"] = msg["tool_call_id"];
        }
        out.push(llm_msg);
      }
    }
    if (!grade) {
      return out;
    }
    return this.apply_image_recency_policy(out);
  }
}

export const REINJECT_SYSTEM_TAG =
  "Restored context — these tool-call outputs from earlier in this conversation are " +
  "reproduced verbatim (after L1 soft-trim) for continuity. Their surrounding turns are " +
  "compressed into the summary above; this block keeps the actual results addressable.\n\n";

export const SUMMARY_SYSTEM_TAG =
  "Prior conversation (compressed checkpoint). " +
  "The UI and database retain full verbatim messages; only this summary is injected for context economy.\n\n";

export function gather_recent_tool_results_for_reinject(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  covers_exclusive_end: number,
  options: { k: number; budget_chars: number },
): Array<[number, string, string]> {
  const { k, budget_chars } = options;
  if (k <= 0 || budget_chars <= 0 || covers_exclusive_end <= 0) {
    return [];
  }
  const upper = Math.min(Math.trunc(covers_exclusive_end), messages.length);
  const tc_lookup = new Map<string, [number, Record<string, unknown>]>();

  const _record_assistant_tcs = (idx: number, msg: unknown): void => {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    const msg_d = msg as Record<string, unknown>;
    if (msg_d["role"] !== "assistant") return;
    const tcs = msg_d["tool_calls"];
    if (!Array.isArray(tcs)) return;
    for (const tc of tcs) {
      if (!tc || typeof tc !== "object" || Array.isArray(tc)) continue;
      const tc_d = tc as Record<string, unknown>;
      const tcid = tc_d["id"];
      if (typeof tcid === "string" && tcid && !tc_lookup.has(tcid)) {
        tc_lookup.set(tcid, [idx, tc_d]);
      }
    }
  };

  const _label_for = (tcid: unknown): string => {
    const tc_info = typeof tcid === "string" ? tc_lookup.get(tcid) : undefined;
    if (tc_info !== undefined) {
      const [, tc] = tc_info;
      const fn_raw = tc["function"];
      const fn = fn_raw && typeof fn_raw === "object" && !Array.isArray(fn_raw) ? (fn_raw as Record<string, unknown>) : {};
      const name = fn["name"] || "?";
      let args_raw = fn["arguments"] ?? "";
      if (typeof args_raw !== "string") {
        try {
          args_raw = JSON.stringify(args_raw);
        } catch {
          args_raw = String(args_raw);
        }
      }
      if ((args_raw as string).length > 240) {
        args_raw = (args_raw as string).slice(0, 240) + "...";
      }
      return `${name}(${args_raw})`;
    }
    return `tool_call_id=${tcid || "?"}`;
  };

  const candidates: Array<[number, unknown, string]> = [];
  let min_seen = upper;
  for (let i = upper - 1; i >= 0; i--) {
    min_seen = i;
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const role = m["role"];
    if (role === "assistant") {
      _record_assistant_tcs(i, m);
      continue;
    }
    if (role !== "tool") continue;
    const text = config.tool_content_to_trimmed_str(m["content"]);
    if (text.trim().length < 200) continue;
    candidates.push([i, m["tool_call_id"], text]);
    if (candidates.length >= k) break;
  }

  if (candidates.length === 0) {
    return [];
  }

  const missing_tcids = new Set<string>();
  for (const [, tcid] of candidates) {
    if (typeof tcid === "string" && tcid && !tc_lookup.has(tcid)) {
      missing_tcids.add(tcid);
    }
  }
  if (missing_tcids.size > 0 && min_seen > 0) {
    for (let i = min_seen - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && typeof m === "object" && m["role"] === "assistant") {
        _record_assistant_tcs(i, m);
        for (const id of tc_lookup.keys()) {
          missing_tcids.delete(id);
        }
        if (missing_tcids.size === 0) break;
      }
    }
  }

  const picked: Array<[number, string, string]> = [];
  let used = 0;
  for (const [i, tcid, text] of candidates) {
    const label = _label_for(tcid);
    const item_size = label.length + text.length + 64;
    if (used + item_size > budget_chars) break;
    picked.push([i, label, text]);
    used += item_size;
    if (picked.length >= k) break;
  }

  picked.sort((a, b) => a[0] - b[0]);
  return picked;
}

export function format_reinject_system_content(items: ReadonlyArray<[number, string, string]>): string | null {
  if (!items || items.length === 0) {
    return null;
  }
  const parts: string[] = [REINJECT_SYSTEM_TAG];
  for (const [idx, label, text] of items) {
    parts.push(`## [msg #${idx}] ${label}`);
    parts.push(text);
    parts.push("");
  }
  return parts.join("\n").replace(/\s+$/, "") + "\n";
}

export function build_llm_messages_with_context_projection(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  options: {
    format_metadata: FormatMetadata;
    reinject_tool_results_count?: number;
    reinject_budget_chars?: number;
    hard_max_chars?: number;
    tail_start?: number | null;
  },
): MessageDict[] {
  const {
    format_metadata,
    reinject_tool_results_count = 0,
    reinject_budget_chars = 0,
    hard_max_chars = 0,
  } = options;
  const has_valid_active =
    active !== null &&
    Boolean(active.summary_text.trim()) &&
    active.covers_exclusive_end >= 0 &&
    active.covers_exclusive_end <= messages.length;

  if (!has_valid_active || active === null) {
    const tool_tiers = config.compute_tool_tiers(messages);
    const ov = config.latest_user_regime_b_override(messages, 0, messages.length, format_metadata, {
      tool_tiers,
      inj_chars: 0,
      overhead_chars: 0,
      hard_max_chars,
    });
    return config.expand_canonical_to_llm_messages(messages, {
      format_metadata,
      tool_tiers,
      user_trim_overrides: ov ? new Map([[ov[0], ov[1]]]) : null,
    });
  }

  const summary_text = active.summary_text.trim();
  const desired_start =
    options.tail_start != null
      ? Math.min(active.covers_exclusive_end, Math.max(0, options.tail_start))
      : active.covers_exclusive_end;
  const tail_start = adjust_tail_start_for_tool_protocol(messages, desired_start);
  const tool_tiers = config.compute_tool_tiers(messages, { start: tail_start });
  const ov = config.latest_user_regime_b_override(messages, tail_start, messages.length, format_metadata, {
    tool_tiers,
    inj_chars: (SUMMARY_SYSTEM_TAG + summary_text).length,
    overhead_chars: 0,
    hard_max_chars,
  });
  const tail = config.expand_canonical_to_llm_messages(messages, {
    start_idx: tail_start,
    format_metadata,
    tool_tiers,
    user_trim_overrides: ov ? new Map([[ov[0], ov[1]]]) : null,
  });
  const prefix_msgs: MessageDict[] = [{ role: "system", content: SUMMARY_SYSTEM_TAG + summary_text }];

  if (reinject_tool_results_count > 0 && reinject_budget_chars > 0) {
    const picks = gather_recent_tool_results_for_reinject(config, messages, tail_start, {
      k: reinject_tool_results_count,
      budget_chars: reinject_budget_chars,
    });
    const content = format_reinject_system_content(picks);
    if (content) {
      prefix_msgs.push({ role: "system", content });
    }
  }
  return [...prefix_msgs, ...tail];
}

export class ContextProjection {
  messages: MessageDict[];
  tail_start: number;
  tail_tokens: number;
  tail_chars: number;
  summary_tokens: number;
  summary_chars: number;
  reinject_tokens: number;
  reinject_chars: number;
  total_tokens: number;

  constructor(options: {
    messages: MessageDict[];
    tail_start: number;
    tail_tokens: number;
    tail_chars: number;
    summary_tokens: number;
    summary_chars: number;
    reinject_tokens: number;
    reinject_chars: number;
    total_tokens: number;
  }) {
    this.messages = options.messages;
    this.tail_start = options.tail_start;
    this.tail_tokens = options.tail_tokens;
    this.tail_chars = options.tail_chars;
    this.summary_tokens = options.summary_tokens;
    this.summary_chars = options.summary_chars;
    this.reinject_tokens = options.reinject_tokens;
    this.reinject_chars = options.reinject_chars;
    this.total_tokens = options.total_tokens;
  }
}

export function _projected_message_weight(
  config: ProjectionConfig,
  message: MessageDict,
  unit: string,
): number {
  const [text, images] = content_text_and_image_count(message["content"]);
  let total = config.weigh_text(text, unit) + config.image_weight(images, unit);
  if (message["role"] === "assistant") {
    const reasoning = message["reasoning_content"];
    if (typeof reasoning === "string") {
      total += config.weigh_text(reasoning, unit);
    }
    const calls = message["tool_calls"];
    if (Array.isArray(calls)) {
      for (const call of calls) {
        if (!call || typeof call !== "object" || Array.isArray(call)) continue;
        const fn = (call as Record<string, unknown>)["function"];
        if (fn && typeof fn === "object" && !Array.isArray(fn)) {
          const args = (fn as Record<string, unknown>)["arguments"];
          total += config.weigh_text(typeof args === "string" ? args : JSON.stringify(args), unit);
        }
      }
    }
  }
  return total;
}

export function _projection_wire_tokens(config: ProjectionConfig, messages: ReadonlyArray<MessageDict>): number {
  if (messages.length === 0) {
    return 0;
  }
  let images = 0;
  const shape = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map((item) => shape(item));
    }
    if (value !== null && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (is_image_block(obj)) {
        images += 1;
        return { type: obj["type"], image: "<binary>" };
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        out[k] = shape(v);
      }
      return out;
    }
    return value;
  };
  const serialized = JSON.stringify(shape(messages));
  return config.estimate_tokens(serialized) + config.image_weight(images, "token");
}

export function build_context_projection(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  options: {
    format_metadata: FormatMetadata;
    min_tail_tokens?: number;
    min_tail_messages?: number;
    max_total_tokens?: number;
    fixed_overhead_tokens?: number;
    prepare_message?: ((msg: MessageDict) => MessageDict) | null;
    reinject_tool_results_count?: number;
    reinject_budget_chars?: number;
    hard_max_chars?: number;
  },
): ContextProjection {
  const {
    format_metadata,
    min_tail_tokens = 0,
    min_tail_messages = 0,
    max_total_tokens = 0,
    fixed_overhead_tokens = 0,
    prepare_message = null,
    reinject_tool_results_count = 0,
    reinject_budget_chars = 0,
    hard_max_chars = 0,
  } = options;
  const prepared = [...messages];
  const ready = new Set<number>();
  const length = prepared.length;

  const prepare = (index: number): void => {
    if (!ready.has(index)) {
      if (prepare_message !== null) {
        prepared[index] = prepare_message({ ...prepared[index]! });
      }
      ready.add(index);
    }
  };

  const align = (start: number): number => {
    if (start > 0 && start < length && prepared[start]?.["role"] === "tool") {
      let anchor = start - 1;
      while (anchor >= 0 && prepared[anchor]?.["role"] === "tool") {
        anchor -= 1;
      }
      if (anchor >= 0) {
        prepare(anchor);
      }
    }
    return adjust_tail_start_for_tool_protocol(prepared, start);
  };

  const valid =
    active !== null &&
    Boolean(active.summary_text.trim()) &&
    active.covers_exclusive_end >= 0 &&
    active.covers_exclusive_end <= length;
  let start = valid && active !== null ? align(active.covers_exclusive_end) : 0;

  const render = (tail_start: number): ContextProjection => {
    for (let index = tail_start; index < length; index++) {
      prepare(index);
    }
    if (valid && reinject_tool_results_count > 0 && reinject_budget_chars > 0) {
      let picked = 0;
      let used = 0;
      for (let index = tail_start - 1; index >= 0; index--) {
        if (prepared[index]?.["role"] !== "tool") continue;
        prepare(index);
        const text = config.tool_content_to_trimmed_str(prepared[index]?.["content"]);
        if (text.trim().length < 200) continue;
        align(index);
        picked += 1;
        used += text.length;
        if (picked >= reinject_tool_results_count || used >= reinject_budget_chars) break;
      }
    }
    const wire = build_llm_messages_with_context_projection(config, prepared, valid ? active : null, {
      format_metadata,
      reinject_tool_results_count,
      reinject_budget_chars,
      hard_max_chars,
      tail_start,
    });
    const summary = valid ? String(wire[0]?.["content"] ?? "") : "";
    let prefix_count = valid ? 1 : 0;
    let reinject = "";
    if (wire.length > prefix_count && wire[prefix_count]?.["role"] === "system") {
      const content = wire[prefix_count]?.["content"];
      if (typeof content === "string" && content.startsWith(REINJECT_SYSTEM_TAG)) {
        reinject = content;
        prefix_count += 1;
      }
    }
    const tail = wire.slice(prefix_count);
    let tail_tokens = 0;
    let tail_chars = 0;
    for (const m of tail) {
      tail_tokens += _projected_message_weight(config, m, "token");
      tail_chars += _projected_message_weight(config, m, "char");
    }
    return new ContextProjection({
      messages: wire,
      tail_start,
      tail_tokens,
      tail_chars,
      summary_tokens: config.estimate_tokens(summary),
      summary_chars: summary.length,
      reinject_tokens: config.estimate_tokens(reinject),
      reinject_chars: reinject.length,
      total_tokens: Math.max(0, fixed_overhead_tokens) + _projection_wire_tokens(config, wire),
    });
  };

  let result = render(start);
  while (valid && start > 0 && (result.tail_tokens < min_tail_tokens || length - start < min_tail_messages)) {
    if (max_total_tokens > 0 && result.total_tokens >= max_total_tokens) break;
    const candidate = align(start - 1);
    if (candidate >= start) break;
    const proposed = render(candidate);
    if (max_total_tokens > 0 && proposed.total_tokens > max_total_tokens) break;
    start = candidate;
    result = proposed;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Summary quality checks and repeated-line abbreviation
// ---------------------------------------------------------------------------

export function cjk_char_ratio(s: string): number {
  if (!s) return 0.0;
  const total = s.length;
  let cnt = 0;
  for (let i = 0; i < total; i++) {
    const cp = s.charCodeAt(i);
    if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3040 && cp <= 0x309f) || (cp >= 0x30a0 && cp <= 0x30ff)) {
      cnt += 1;
    }
  }
  return cnt / Math.max(1, total);
}

const _REPETITION_THRESHOLD = 3;
const _REPETITION_MIN_LINE_LENGTH = 30;
const _NON_SPACE_DELIMITED_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]/u;

export function detect_repeated_lines(
  s: string,
  options?: { threshold?: number; min_line_len?: number },
): string | null {
  if (!s) return null;
  const threshold = options?.threshold ?? _REPETITION_THRESHOLD;
  const min_line_len = options?.min_line_len ?? _REPETITION_MIN_LINE_LENGTH;
  const counts = new Map<string, number>();
  for (const line of s.split("\n")) {
    const l = line.trim();
    if (l.length < min_line_len) continue;
    const next = (counts.get(l) ?? 0) + 1;
    counts.set(l, next);
    if (next >= threshold) return l;
  }
  return null;
}

export function abbreviate_repeated_summary_lines(summary: string): string {
  const counts = new Map<string, number>();
  const lines = summary.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line.length < _REPETITION_MIN_LINE_LENGTH) continue;
    const count = (counts.get(line) ?? 0) + 1;
    counts.set(line, count);
    if (count < _REPETITION_THRESHOLD) continue;
    const preview = _NON_SPACE_DELIMITED_RE.test(line)
      ? line.slice(0, 15)
      : line.split(/\s+/).slice(0, 10).join(" ");
    lines[index] = `（repeat：“${preview}...”）`;
  }
  return lines.join("\n");
}

export function quality_gate_diagnostics(
  summary_text: string,
  transcript: string,
  options?: { prev_text?: string; enabled?: boolean },
): Record<string, string | number> | null {
  const enabled = options?.enabled ?? true;
  if (!enabled) return null;
  const prev_text = options?.prev_text ?? "";
  const length = summary_text.length;
  if (!summary_text) {
    return { code: "empty_summary", summary_chars: length, minimum_chars: 1 };
  }
  const floor = Math.max(800, Math.trunc(0.4 * prev_text.length));
  if (length < floor) {
    return {
      code: "too_short",
      summary_chars: length,
      minimum_chars: floor,
      previous_summary_chars: prev_text.length,
      base_minimum_chars: 800,
      previous_summary_fraction: 0.4,
    };
  }
  const tr_cjk = cjk_char_ratio(transcript);
  const sm_cjk = cjk_char_ratio(summary_text);
  if (tr_cjk > 0.3 && sm_cjk + 0.25 < tr_cjk) {
    return {
      code: "language_shift",
      transcript_cjk_ratio: tr_cjk,
      summary_cjk_ratio: sm_cjk,
      cjk_ratio_drop: tr_cjk - sm_cjk,
      transcript_cjk_threshold: 0.3,
      cjk_drop_threshold: 0.25,
    };
  }
  return null;
}

export function quality_gate_check(
  summary_text: string,
  transcript: string,
  options?: { prev_text?: string; enabled?: boolean },
): string | null {
  const details = quality_gate_diagnostics(summary_text, transcript, options);
  if (details === null) return null;
  const code = String(details["code"]);
  if (code === "too_short") {
    return `too_short(len=${details["summary_chars"]}, floor=${details["minimum_chars"]})`;
  }
  if (code === "language_shift") {
    return (
      `language_shift(transcript_cjk=${Number(details["transcript_cjk_ratio"]).toFixed(2)}, ` +
      `summary_cjk=${Number(details["summary_cjk_ratio"]).toFixed(2)})`
    );
  }
  return code;
}

export const FROM_SCRATCH_SUMMARY_PROMPT = `You compress a conversation transcript so another assistant can continue working seamlessly from this checkpoint.

LANGUAGE: Write the summary in the SAME LANGUAGE as the bulk of the transcript. If the transcript is predominantly Chinese (Han characters), the summary MUST be in Chinese — do NOT switch to English bullet style. If mixed, follow the primary language; only use the other language inside verbatim quotes.

LENGTH: Aim for a substantial summary — typically 4000–10000 characters for a long transcript. Do not abbreviate aggressively; preserve specificity over brevity. The downstream assistant relies entirely on this summary for everything older than the verbatim tail.

PRESERVE VERBATIM where they appear:
- File paths, document IDs, URLs, model names, error strings, numeric metrics (PSNR / SSIM / sizes / counts / timestamps)
- Every user-stated rule, convention, or agreement — quote the user's own wording verbatim, using an attribution phrase in the transcript's own language (e.g. \`the user said: "..."\`, or its equivalent in Chinese if the transcript is in Chinese). These are load-bearing for future behavior.
- The user's intent and goal across the most recent turns (do not paraphrase it away)
- Key tool-call results the user later referenced (file reads, command outputs, document reads)

OUTLINE (use these section headings, in this order; keep a heading even if its body is short):

## Goals
## Constraints / preferences  (← include all user-stated rules / conventions / "from now on …" agreements; quote the user)
## Progress (done / in progress / blocked)
## Key decisions
## Open questions / TODOs
## Critical references (paths, IDs, links, key tool-call results — paste enough of each result that the next assistant can use it without re-running the tool)
## Recent context (turn-by-turn summary of the last ~10 user/assistant turns so continuity is preserved)

Transcript:
---
{transcript}
---

Output ONLY the structured summary. No preamble. No closing remarks. Match the transcript's language.`;

export const DEFAULT_SUMMARIZER_SYSTEM_PROMPT =
  "You compress conversation transcripts into faithful, language-preserving " +
  "structured notes. Output only the requested sections. NEVER switch the output " +
  "language away from the transcript's primary language (in particular, do not " +
  "translate Chinese conversations into English summaries).";

export function serialize_messages_for_summary(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  start: number,
  end: number,
): string {
  const lines: string[] = [];
  const lo = Math.max(0, start);
  const hi = Math.min(end, messages.length);
  for (let i = lo; i < hi; i++) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m["role"] ?? "");
    if (role === "user") {
      lines.push(`[User]: ${text_from_content(m["content"])}`);
    } else if (role === "assistant") {
      const tcs = m["tool_calls"];
      const body = text_from_content(m["content"]);
      if (body) lines.push(`[Assistant]: ${body}`);
      if (Array.isArray(tcs) && tcs.length > 0) {
        for (const tc of tcs.slice(0, 20)) {
          if (!tc || typeof tc !== "object" || Array.isArray(tc)) continue;
          const fn = (tc as Record<string, unknown>)["function"];
          const fnObj = fn && typeof fn === "object" && !Array.isArray(fn) ? (fn as Record<string, unknown>) : {};
          const name = fnObj["name"] || "";
          const args = fnObj["arguments"] ?? "";
          let arg_s = typeof args === "string" ? args : JSON.stringify(args);
          if (arg_s.length > 1200) arg_s = arg_s.slice(0, 1200) + "...";
          lines.push(`[Assistant tool]: ${name}(${arg_s})`);
        }
      }
    } else if (role === "tool") {
      const s = config.tool_content_to_trimmed_str(m["content"]);
      const tid = m["tool_call_id"] || "";
      lines.push(`[Tool ${tid}]: ${s}`);
    } else {
      lines.push(`[${role}]: ${text_from_content(m["content"])}`);
    }
  }
  return lines.join("\n\n");
}

export function build_from_scratch_transcript(
  config: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  new_until: number,
  format_metadata: FormatMetadata,
  options: { max_transcript_chars: number },
): string {
  const end = Math.max(0, Math.min(Math.trunc(new_until), messages.length));
  if (end <= 0) return "";
  const suffix = config.suffix_l1_totals(messages, format_metadata, { unit: "char" });
  const full_size = end <= suffix.length - 1 ? suffix[0]! - suffix[end]! : suffix[0]!;
  if (full_size <= options.max_transcript_chars) {
    return serialize_messages_for_summary(config, messages, 0, end);
  }
  let start = 0;
  for (let i = 0; i < end; i++) {
    const size_from_i = end <= suffix.length - 1 ? suffix[i]! - suffix[end]! : suffix[i]!;
    if (size_from_i <= options.max_transcript_chars) {
      start = i;
      break;
    }
  }
  const body = serialize_messages_for_summary(config, messages, start, end);
  if (start > 0) {
    const prelude =
      `[Earlier ${start} message(s) truncated due to transcript cap ` +
      `(${full_size} chars > ${options.max_transcript_chars}); their content is NOT included in this compaction ` +
      `run. The downstream agent only sees the summary derived from messages[${start}:${end}). ` +
      `Use the existing 'Critical references' / 'Recent context' sections to mention ` +
      `anything in those earlier messages you still know about from prior context.]\n\n`;
    return prelude + body;
  }
  return body;
}

export type CompleteCallback = (params: {
  model: string;
  messages: MessageDict[];
  max_tokens: number;
  temperature: number;
}) => string | Promise<string>;

export async function default_summarize(
  complete: CompleteCallback,
  options: {
    model: string;
    transcript: string;
    max_output_tokens: number;
    prompt_template?: string;
    system_prompt?: string;
    temperature?: number;
  },
): Promise<string> {
  const prompt_template = options.prompt_template ?? FROM_SCRATCH_SUMMARY_PROMPT;
  const system_prompt = options.system_prompt ?? DEFAULT_SUMMARIZER_SYSTEM_PROMPT;
  const temperature = options.temperature ?? 0.2;
  const user_prompt = prompt_template.replace("{transcript}", () => options.transcript);
  const result = await complete({
    model: options.model,
    messages: [
      { role: "system", content: system_prompt },
      { role: "user", content: user_prompt },
    ],
    max_tokens: options.max_output_tokens,
    temperature,
  });
  return (result || "").trim();
}

export interface CompactionPolicyOptions {
  enabled?: boolean;
  verbatim_min_tokens?: number;
  verbatim_max_tokens_abs?: number;
  verbatim_hard_max_tokens_abs?: number;
  verbatim_min_tail_tokens_abs?: number;
  verbatim_min_tail_messages?: number;
  max_window_fraction?: number;
  min_window_fraction?: number;
  small_window_floor_tokens?: number;
  min_tail_window_fraction?: number;
  ignore_system_overhead?: boolean;
  reserved_tail_messages?: number;
  quality_gate_enabled?: boolean;
  max_output_tokens?: number;
  max_transcript_chars?: number;
  reinject_tool_results_count?: number;
  reinject_budget_chars?: number;
  verbatim_min_chars?: number;
  verbatim_max_chars?: number;
  verbatim_hard_max_chars?: number;
  verbatim_min_tail_chars?: number;
}

export class CompactionPolicy {
  enabled: boolean;
  verbatim_min_tokens: number;
  verbatim_max_tokens_abs: number;
  verbatim_hard_max_tokens_abs: number;
  verbatim_min_tail_tokens_abs: number;
  verbatim_min_tail_messages: number;
  max_window_fraction: number;
  min_window_fraction: number;
  small_window_floor_tokens: number;
  min_tail_window_fraction: number;
  ignore_system_overhead: boolean;
  reserved_tail_messages: number;
  quality_gate_enabled: boolean;
  max_output_tokens: number;
  max_transcript_chars: number;
  reinject_tool_results_count: number;
  reinject_budget_chars: number;
  verbatim_min_chars: number;
  verbatim_max_chars: number;
  verbatim_hard_max_chars: number;
  verbatim_min_tail_chars: number;

  constructor(options: CompactionPolicyOptions = {}) {
    this.enabled = options.enabled ?? false;
    this.verbatim_min_tokens = options.verbatim_min_tokens ?? 0;
    this.verbatim_max_tokens_abs = options.verbatim_max_tokens_abs ?? 64_000;
    this.verbatim_hard_max_tokens_abs = options.verbatim_hard_max_tokens_abs ?? 80_000;
    this.verbatim_min_tail_tokens_abs = options.verbatim_min_tail_tokens_abs ?? 20_000;
    this.verbatim_min_tail_messages = options.verbatim_min_tail_messages ?? 0;
    this.max_window_fraction = options.max_window_fraction ?? 0.66;
    this.min_window_fraction = options.min_window_fraction ?? 0.33;
    this.small_window_floor_tokens = options.small_window_floor_tokens ?? 20_000;
    this.min_tail_window_fraction = options.min_tail_window_fraction ?? 0.25;
    this.ignore_system_overhead = options.ignore_system_overhead ?? false;
    this.reserved_tail_messages = options.reserved_tail_messages ?? 20;
    this.quality_gate_enabled = options.quality_gate_enabled ?? true;
    this.max_output_tokens = options.max_output_tokens ?? 16_384;
    this.max_transcript_chars = options.max_transcript_chars ?? 80_000;
    this.reinject_tool_results_count = options.reinject_tool_results_count ?? 6;
    this.reinject_budget_chars = options.reinject_budget_chars ?? 24_000;
    this.verbatim_min_chars = options.verbatim_min_chars ?? 8_000;
    this.verbatim_max_chars = options.verbatim_max_chars ?? 100_000;
    this.verbatim_hard_max_chars = options.verbatim_hard_max_chars ?? 150_000;
    this.verbatim_min_tail_chars = options.verbatim_min_tail_chars ?? 0;
  }

  private _window_usable(window_usable: number): number {
    return window_usable >= this.small_window_floor_tokens ? window_usable : 0;
  }

  verbatim_max_tokens(window_usable: number): number {
    const w = this._window_usable(window_usable);
    if (w > 0) return Math.max(1, Math.trunc(w * this.max_window_fraction));
    return Math.max(1, this.verbatim_max_tokens_abs);
  }

  verbatim_hard_max_tokens(window_usable: number): number {
    const soft = this.verbatim_max_tokens(window_usable);
    const w = this._window_usable(window_usable);
    if (w > 0) return Math.max(soft + 1, Math.trunc(w * 0.95));
    return Math.max(soft + 1, this.verbatim_hard_max_tokens_abs);
  }

  verbatim_min_tail_tokens(window_usable: number): number {
    const w = this._window_usable(window_usable);
    if (w <= 0) return this.verbatim_min_tail_tokens_abs;
    return Math.max(0, Math.min(this.verbatim_min_tail_tokens_abs, Math.trunc(w * this.min_tail_window_fraction)));
  }

  verbatim_bounds_tok(window_usable: number): [number, number] {
    const mn = this.verbatim_min_tokens;
    let mx = this.verbatim_max_tokens(window_usable);
    if (mx <= mn) mx = mn + 1;
    return [mn, mx];
  }

  thresholds(window_usable: number): [number, number, number] {
    const trigger = this.verbatim_max_tokens(window_usable);
    const w = this._window_usable(window_usable);
    if (w <= 0) {
      return [trigger, this.verbatim_min_tokens, trigger];
    }
    let target_hi = Math.max(1, Math.trunc(w * this.min_window_fraction));
    const min_tail = this.verbatim_min_tail_tokens(window_usable);
    const margin = Math.max(4_000, Math.floor(min_tail / 2));
    const floor_hi = min_tail + margin;
    if (target_hi < floor_hi) {
      target_hi = trigger - 1 > floor_hi ? Math.min(trigger - 1, floor_hi) : floor_hi;
    }
    const slack = Math.max(1, Math.floor(target_hi / 4));
    const target_lo = Math.max(0, target_hi - slack);
    return [trigger, target_lo, target_hi];
  }

  selection_target_tokens(window_usable: number): number {
    const w = this._window_usable(window_usable);
    if (w <= 0) return this.thresholds(window_usable)[2];
    return Math.max(1, Math.trunc(w * this.min_window_fraction));
  }

  decision_overhead_tokens(
    estimator: ProjectionConfig,
    primary_system_l1_chars: number,
    tools_schema_l1_chars: number,
    options?: { primary_system_l1_tokens?: number | null; tools_schema_l1_tokens?: number | null },
  ): number {
    if (this.ignore_system_overhead) return 0;
    const primary =
      options?.primary_system_l1_tokens != null
        ? Math.max(0, Math.trunc(options.primary_system_l1_tokens))
        : estimator.approx_tokens_from_chars(Math.trunc(primary_system_l1_chars));
    const tools =
      options?.tools_schema_l1_tokens != null
        ? Math.max(0, Math.trunc(options.tools_schema_l1_tokens))
        : estimator.approx_tokens_from_chars(Math.trunc(tools_schema_l1_chars));
    return primary + tools;
  }

  summary_injection_tokens(estimator: ProjectionConfig, summary_text: string): number {
    return estimator.estimate_tokens(SUMMARY_SYSTEM_TAG + (summary_text || ""));
  }
}

export function compute_ideal_covers_exclusive_end(
  policy: CompactionPolicy,
  estimator: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  min_c: number,
  max_c: number,
  format_metadata: FormatMetadata,
  options?: { overhead?: number; window_usable?: number },
): number {
  const L = messages.length;
  if (L <= 0) return 0;
  const oh = Math.max(0, Math.trunc(options?.overhead ?? 0));
  const mc = Math.max(0, min_c);
  const xc = Math.max(mc + 1, max_c);
  const window_usable = options?.window_usable ?? 0;

  const reserved_n = policy.reserved_tail_messages;
  const upper_n_inclusive = L > reserved_n ? Math.max(0, L - 1 - reserved_n) : Math.max(0, L - 1);
  const suffix = estimator.suffix_l1_totals(messages, format_metadata, { unit: "token" });
  const min_tail_tok = policy.verbatim_min_tail_tokens(window_usable);

  const _tail_ok = (ts: number): boolean =>
    estimator.tail_verbatim_constraints_met(messages, ts, format_metadata, {
      min_tail_count: min_tail_tok,
      min_tail_messages: policy.verbatim_min_tail_messages,
      suffix,
      unit: "token",
    });

  const _tot_and_tail = (n: number): [number, number] => {
    const ts = adjust_tail_start_for_tool_protocol(messages, n);
    return [oh + suffix[ts]!, ts];
  };

  let raw = -1;
  for (let n = upper_n_inclusive; n >= 0; n--) {
    const [tot, ts] = _tot_and_tail(n);
    if (!_tail_ok(ts)) continue;
    if (tot >= mc && tot <= xc) {
      raw = n;
      break;
    }
  }
  if (raw < 0) {
    for (let n = upper_n_inclusive; n >= 0; n--) {
      const [tot, ts] = _tot_and_tail(n);
      if (!_tail_ok(ts)) continue;
      if (tot <= xc) {
        raw = n;
        break;
      }
    }
  }
  if (raw < 0) {
    for (let n = upper_n_inclusive; n >= 0; n--) {
      const [tot, ts] = _tot_and_tail(n);
      if (!_tail_ok(ts)) continue;
      if (tot >= mc) {
        raw = n;
        break;
      }
    }
  }
  if (raw < 0) raw = 0;
  if (raw >= L) raw = Math.max(0, L - 1);
  return adjust_tail_start_for_tool_protocol(messages, raw);
}

export class CompactionPlan {
  prev_end: number;
  prev_text: string;
  new_until: number;

  constructor(options: { prev_end: number; prev_text: string; new_until: number }) {
    this.prev_end = options.prev_end;
    this.prev_text = options.prev_text;
    this.new_until = options.new_until;
  }
}

export function plan_new_compaction(
  policy: CompactionPolicy,
  estimator: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  format_metadata: FormatMetadata,
  options?: {
    primary_system_l1_chars?: number;
    tools_schema_l1_chars?: number;
    primary_system_l1_tokens?: number | null;
    tools_schema_l1_tokens?: number | null;
    window_usable?: number;
    force?: boolean;
  },
): CompactionPlan | null {
  if (!policy.enabled || messages.length < 2) return null;
  const window_usable = options?.window_usable ?? 0;
  const force = options?.force ?? false;
  const [trigger, target_lo, target_hi] = policy.thresholds(window_usable);
  const overhead_fixed = policy.decision_overhead_tokens(
    estimator,
    options?.primary_system_l1_chars ?? 0,
    options?.tools_schema_l1_chars ?? 0,
    {
      primary_system_l1_tokens: options?.primary_system_l1_tokens,
      tools_schema_l1_tokens: options?.tools_schema_l1_tokens,
    },
  );
  let prev_end = 0;
  let prev_text = "";
  if (active !== null) {
    prev_end = Math.max(0, active.covers_exclusive_end);
    prev_text = (active.summary_text || "").trim();
  }
  const prev_inj = prev_text ? policy.summary_injection_tokens(estimator, prev_text) : 0;
  const overhead = overhead_fixed + prev_inj;
  const tail_now = estimator.verbatim_slice_char_count(messages, prev_end, messages.length, format_metadata, {
    unit: "token",
  });
  if (!force && overhead + tail_now <= trigger) return null;
  const new_until = compute_ideal_covers_exclusive_end(
    policy,
    estimator,
    messages,
    target_lo,
    target_hi,
    format_metadata,
    { overhead, window_usable },
  );
  if (new_until <= 0 || new_until >= messages.length || new_until <= prev_end) return null;
  return new CompactionPlan({ prev_end, prev_text, new_until });
}

export class RepairOutcome {
  changed: boolean;
  new_active_id: string | null;
  prune_above_exclusive_end: number | null;

  constructor(options: {
    changed: boolean;
    new_active_id?: string | null;
    prune_above_exclusive_end?: number | null;
  }) {
    this.changed = options.changed;
    this.new_active_id = options.new_active_id ?? null;
    this.prune_above_exclusive_end = options.prune_above_exclusive_end ?? null;
  }
}

export function try_rehome_from_archive(
  _policy: CompactionPolicy,
  _estimator: ProjectionConfig,
  _messages: ReadonlyArray<MessageDict>,
  archive: ReadonlyArray<CompactionRecord>,
  msg_len: number,
  _format_metadata: FormatMetadata,
): RepairOutcome | null {
  if (msg_len <= 0) return null;
  let best_e = -1;
  let best_id: string | null = null;
  for (const rec of archive) {
    const e = rec.covers_exclusive_end;
    if (e < 0 || e > msg_len) continue;
    const st = (rec.summary_text || "").trim();
    if (st.length < 40 || !rec.id) continue;
    if (e > best_e) {
      best_e = e;
      best_id = rec.id;
    }
  }
  if (best_id === null) return null;
  return new RepairOutcome({ changed: true, new_active_id: best_id, prune_above_exclusive_end: best_e });
}

export function repair_active(
  policy: CompactionPolicy,
  estimator: ProjectionConfig,
  messages: ReadonlyArray<MessageDict>,
  active: CompactionRecord | null,
  archive: ReadonlyArray<CompactionRecord>,
  format_metadata: FormatMetadata,
  options?: {
    active_id?: string | null;
    primary_system_l1_chars?: number;
    tools_schema_l1_chars?: number;
    window_usable?: number;
  },
): RepairOutcome {
  const L = messages.length;
  if (active === null) {
    const had_dangling_id = Boolean(options?.active_id);
    const rehome = try_rehome_from_archive(policy, estimator, messages, archive, L, format_metadata);
    if (rehome !== null) return rehome;
    if (had_dangling_id) return new RepairOutcome({ changed: true, new_active_id: null });
    return new RepairOutcome({ changed: false });
  }
  const end_exc = active.covers_exclusive_end;
  if (end_exc >= 0 && end_exc <= L && active.summary_text.trim()) {
    return new RepairOutcome({ changed: false });
  }
  const rehome = try_rehome_from_archive(policy, estimator, messages, archive, L, format_metadata);
  if (rehome !== null) return rehome;
  return new RepairOutcome({ changed: true, new_active_id: null });
}
