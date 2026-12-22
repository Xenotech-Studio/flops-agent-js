/**
 * History conversion, fidelity markers, and canonical session message builders
 * for bridging existing `Session` histories with realtime model calls.
 *
 * Mirror of Python `flops_agent/realtime/history.py`.
 */
import {
  ProjectionConfig,
  adjust_tail_start_for_tool_protocol,
  content_text_and_image_count,
  is_image_block,
  middle_omit_trim,
} from "../engine/compaction.js";
import { ToolCall, ToolFunction } from "../entities/contracts.js";
import type { MessageDict } from "../entities/session.js";
import type { CompactionRecord } from "../seams/compaction_store.js";
import { result_to_content, tool_call_to_openai } from "../tools/schema.js";

export const REALTIME_META_KEY = "realtime";

export type HistoryFidelityCode =
  | "audio_not_recoverable"
  | "assistant_audio_not_replayable"
  | "summary_replaced_older_turns"
  | "reasoning_omitted"
  | "media_degraded"
  | "content_trimmed"
  | "orphaned_tool_result_dropped"
  | "unanswered_tool_call_detected"
  | "flattened_to_instructions"
  | "degraded_to_instructions"
  | "interrupted_turn_in_history"
  | "pending_asr_placeholder_in_history";

export type HistoryReplayMode =
  | "none"
  | "conversation_items"
  | "mixed"
  | "instructions_context";

export type DanglingToolCallPolicy = "synthesize_unknown" | "synthesize_abort" | "drop" | "keep";

export type WriteBackFidelity =
  | "exact_text"
  | "exact_structured"
  | "asr_transcript_only"
  | "pending_asr_transcript"
  | "asr_incomplete"
  | "asr_failed"
  | "assistant_transcript_only"
  | "truncated_on_interrupt"
  | "client_aligned_interrupt"
  | "synthetic_abort"
  | "delivery_unknown"
  | "media_placeholder";

export class HistoryFidelityWarning {
  readonly code: HistoryFidelityCode;
  readonly message: string;
  readonly source_index: number | null;
  readonly item_count: number;

  constructor(options: {
    code: HistoryFidelityCode;
    message: string;
    source_index?: number | null;
    item_count?: number;
  }) {
    this.code = options.code;
    this.message = options.message;
    this.source_index = options.source_index ?? null;
    this.item_count = options.item_count ?? 1;
    Object.freeze(this);
  }
}

export class RealtimeHistoryMessage {
  readonly kind = "message" as const;
  readonly role: "system" | "user" | "assistant";
  readonly text: string;
  readonly images: readonly string[];
  readonly source_index: number | null;
  readonly from_realtime_call_id: string | null;
  readonly interrupted: boolean;
  readonly heard_audio_end_ms: number | null;

  constructor(options: {
    role: "system" | "user" | "assistant";
    text: string;
    images?: ReadonlyArray<string>;
    source_index?: number | null;
    from_realtime_call_id?: string | null;
    interrupted?: boolean;
    heard_audio_end_ms?: number | null;
  }) {
    this.role = options.role;
    this.text = options.text;
    this.images = Object.freeze([...(options.images ?? [])]);
    this.source_index = options.source_index ?? null;
    this.from_realtime_call_id = options.from_realtime_call_id ?? null;
    this.interrupted = options.interrupted ?? false;
    this.heard_audio_end_ms = options.heard_audio_end_ms ?? null;
    Object.freeze(this);
  }
}

export class RealtimeHistoryToolCall {
  readonly kind = "function_call" as const;
  readonly historical = true as const;
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
  readonly source_index: number | null;

  constructor(options: {
    call_id: string;
    name: string;
    arguments: string;
    source_index?: number | null;
  }) {
    this.call_id = options.call_id;
    this.name = options.name;
    this.arguments = options.arguments;
    this.source_index = options.source_index ?? null;
    Object.freeze(this);
  }
}

export class RealtimeHistoryToolResult {
  readonly kind = "function_call_output" as const;
  readonly historical = true as const;
  readonly call_id: string;
  readonly output: string;
  readonly tool_name: string | null;
  readonly source_index: number | null;

  constructor(options: {
    call_id: string;
    output: string;
    tool_name?: string | null;
    source_index?: number | null;
  }) {
    this.call_id = options.call_id;
    this.output = options.output;
    this.tool_name = options.tool_name ?? null;
    this.source_index = options.source_index ?? null;
    Object.freeze(this);
  }
}

export type RealtimeHistoryItem =
  | RealtimeHistoryMessage
  | RealtimeHistoryToolCall
  | RealtimeHistoryToolResult;

export class RealtimeHistorySeed {
  readonly summary_text: string | null;
  readonly summary_covers_exclusive_end: number | null;
  readonly items: readonly RealtimeHistoryItem[];
  readonly total_source_messages: number;
  readonly included_start_index: number;
  readonly warnings: readonly HistoryFidelityWarning[];
  readonly lossless: boolean;
  readonly contains_unrecoverable_audio: boolean;

  constructor(options: {
    summary_text?: string | null;
    summary_covers_exclusive_end?: number | null;
    items?: ReadonlyArray<RealtimeHistoryItem>;
    total_source_messages?: number;
    included_start_index?: number;
    warnings?: ReadonlyArray<HistoryFidelityWarning>;
    lossless?: boolean;
    contains_unrecoverable_audio?: boolean;
  } = {}) {
    this.summary_text = options.summary_text ?? null;
    this.summary_covers_exclusive_end = options.summary_covers_exclusive_end ?? null;
    this.items = Object.freeze([...(options.items ?? [])]);
    this.total_source_messages = options.total_source_messages ?? 0;
    this.included_start_index = options.included_start_index ?? 0;
    this.warnings = Object.freeze([...(options.warnings ?? [])]);
    this.lossless = options.lossless ?? false;
    this.contains_unrecoverable_audio = options.contains_unrecoverable_audio ?? false;
    Object.freeze(this);
  }

  get seeded_call_ids(): ReadonlySet<string> {
    const out = new Set<string>();
    for (const item of this.items) {
      if (item instanceof RealtimeHistoryToolCall || item instanceof RealtimeHistoryToolResult) {
        out.add(item.call_id);
      }
    }
    return out;
  }

  get is_empty(): boolean {
    return !this.summary_text && this.items.length === 0;
  }
}

export class HistoryReplayReport {
  readonly mode: HistoryReplayMode;
  readonly injected_item_count: number;
  readonly degraded_item_count: number;
  readonly summary_injected: boolean;
  readonly audio_lossless: boolean;
  readonly lossless: boolean;
  readonly warnings: readonly HistoryFidelityWarning[];
  readonly seeded_call_ids: ReadonlySet<string>;

  constructor(options: {
    mode: HistoryReplayMode;
    injected_item_count?: number;
    degraded_item_count?: number;
    summary_injected?: boolean;
    audio_lossless?: boolean;
    lossless?: boolean;
    warnings?: ReadonlyArray<HistoryFidelityWarning>;
    seeded_call_ids?: Iterable<string>;
  }) {
    this.mode = options.mode;
    this.injected_item_count = options.injected_item_count ?? 0;
    this.degraded_item_count = options.degraded_item_count ?? 0;
    this.summary_injected = options.summary_injected ?? false;
    this.audio_lossless = options.audio_lossless ?? false;
    this.lossless = options.lossless ?? false;
    this.warnings = Object.freeze([...(options.warnings ?? [])]);
    this.seeded_call_ids = new Set(options.seeded_call_ids ?? []);
    Object.freeze(this);
  }
}

function _extractInlineDataUriImages(content: unknown): [readonly string[], number] {
  if (!Array.isArray(content)) {
    return [[], 0];
  }
  const inline: string[] = [];
  let nonInline = 0;
  for (const block of content) {
    if (!is_image_block(block)) {
      continue;
    }
    const b = block as Record<string, unknown>;
    let url: string | null = null;
    const imgUrl = b["image_url"];
    if (typeof imgUrl === "string") {
      url = imgUrl;
    } else if (imgUrl && typeof imgUrl === "object" && !Array.isArray(imgUrl)) {
      const rawU = (imgUrl as Record<string, unknown>)["url"];
      if (typeof rawU === "string") {
        url = rawU;
      }
    }
    if (url && url.startsWith("data:image/")) {
      inline.push(url);
    } else {
      nonInline += 1;
    }
  }
  return [inline, nonInline];
}

function _extractToolCalls(msg: Record<string, unknown>): Array<[string, string, string]> {
  const raw = msg["tool_calls"];
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: Array<[string, string, string]> = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const entry = raw[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const tc = entry as Record<string, unknown>;
    const fnRaw = tc["function"];
    const fn =
      fnRaw && typeof fnRaw === "object" && !Array.isArray(fnRaw)
        ? (fnRaw as Record<string, unknown>)
        : {};
    const name = String(fn["name"] ?? "");
    if (!name) {
      continue;
    }
    const rawId = tc["id"];
    const callId = typeof rawId === "string" && rawId ? rawId : `hist_call_${idx}`;
    const rawArgs = fn["arguments"];
    let argsStr: string;
    if (typeof rawArgs === "string") {
      argsStr = rawArgs;
    } else if (rawArgs === null || rawArgs === undefined) {
      argsStr = "{}";
    } else {
      try {
        argsStr = JSON.stringify(rawArgs);
      } catch {
        argsStr = String(rawArgs);
      }
    }
    out.push([callId, name, argsStr]);
  }
  return out;
}

function _itemCharWeight(item: RealtimeHistoryItem): number {
  if (item instanceof RealtimeHistoryMessage) {
    return item.text.length + item.images.reduce((acc, s) => acc + s.length, 0);
  }
  if (item instanceof RealtimeHistoryToolCall) {
    return item.name.length + item.arguments.length;
  }
  return item.output.length;
}

function _groupAtomicUnits(items: ReadonlyArray<RealtimeHistoryItem>): RealtimeHistoryItem[][] {
  const n = items.length;
  const lastResultIdx = new Map<string, number>();
  for (let idx = 0; idx < n; idx++) {
    const it = items[idx]!;
    if (it instanceof RealtimeHistoryToolResult) {
      lastResultIdx.set(it.call_id, idx);
    }
  }
  const units: RealtimeHistoryItem[][] = [];
  let i = 0;
  while (i < n) {
    const it = items[i]!;
    if (it instanceof RealtimeHistoryToolCall) {
      let end = Math.max(i, lastResultIdx.get(it.call_id) ?? i);
      let j = i;
      while (j <= end) {
        const cur = items[j]!;
        if (cur instanceof RealtimeHistoryToolCall) {
          end = Math.max(end, lastResultIdx.get(cur.call_id) ?? j);
        }
        j += 1;
      }
      units.push(items.slice(i, end + 1));
      i = end + 1;
    } else {
      units.push([it]);
      i += 1;
    }
  }
  return units;
}

export interface BuildRealtimeHistorySeedOptions {
  summary?: string | null;
  compaction?: CompactionRecord | null;
  recent_message_limit?: number | null;
  max_history_chars?: number;
  projection_config?: ProjectionConfig | null;
  include_tool_history?: boolean;
  include_inline_images?: boolean;
  dangling_tool_call_policy?: DanglingToolCallPolicy;
}

export function build_realtime_history_seed(
  messages: ReadonlyArray<MessageDict>,
  options: BuildRealtimeHistorySeedOptions = {},
): RealtimeHistorySeed {
  const cfg = options.projection_config ?? new ProjectionConfig();
  const compaction = options.compaction ?? null;
  let summaryText =
    options.summary !== undefined && options.summary !== null
      ? options.summary
      : compaction
        ? compaction.summary_text
        : null;
  if (summaryText !== null) {
    summaryText = summaryText.trim() || null;
  }
  const coversEnd = compaction ? compaction.covers_exclusive_end : null;
  const recentMessageLimit =
    options.recent_message_limit === undefined ? 24 : options.recent_message_limit;
  const maxHistoryChars = options.max_history_chars ?? 24_000;
  const includeToolHistory = options.include_tool_history ?? true;
  const includeInlineImages = options.include_inline_images ?? false;
  const danglingPolicy: DanglingToolCallPolicy =
    options.dangling_tool_call_policy ?? "synthesize_unknown";

  const rawMsgs: MessageDict[] = messages.map((m) => ({ ...m }));
  const total = rawMsgs.length;
  const warnings: HistoryFidelityWarning[] = [];

  if (total === 0 && !summaryText) {
    return new RealtimeHistorySeed({
      summary_text: null,
      summary_covers_exclusive_end: coversEnd,
      items: [],
      total_source_messages: 0,
      included_start_index: 0,
      warnings: [],
      lossless: true,
      contains_unrecoverable_audio: false,
    });
  }

  let start = 0;
  if (coversEnd !== null && coversEnd > 0 && coversEnd <= total) {
    start = coversEnd;
  }
  if (recentMessageLimit !== null && recentMessageLimit >= 0) {
    const limitStart = Math.max(0, total - recentMessageLimit);
    if (limitStart > start) {
      start = limitStart;
    }
  }
  start = adjust_tail_start_for_tool_protocol(rawMsgs, start);

  if (start > 0) {
    warnings.push(
      new HistoryFidelityWarning({
        code: "summary_replaced_older_turns",
        message: `Messages [0:${start}) of ${total} are not replayed verbatim (${
          summaryText ? "covered by summary" : "outside recent window"
        }).`,
        source_index: 0,
        item_count: start,
      }),
    );
  }

  let items: RealtimeHistoryItem[] = [];
  const seenCallIds = new Map<string, string>();
  let containsUnrecoverableAudio = false;
  let reasoningOmittedCount = 0;
  let trimmedCount = 0;
  let mediaDegradedCount = 0;

  for (let idx = start; idx < total; idx++) {
    const msg = rawMsgs[idx]!;
    const role = String(msg["role"] ?? "");
    const rtRaw = msg[REALTIME_META_KEY];
    const rtMeta =
      rtRaw && typeof rtRaw === "object" && !Array.isArray(rtRaw)
        ? (rtRaw as Record<string, unknown>)
        : {};
    const fromCallId = typeof rtMeta["call_id"] === "string" ? rtMeta["call_id"] : null;
    const interrupted = Boolean(rtMeta["interrupted"]);
    const heardMsRaw = rtMeta["heard_audio_end_ms"];
    const heardMs = typeof heardMsRaw === "number" && Number.isInteger(heardMsRaw) ? heardMsRaw : null;

    if (rtMeta["modality"] === "audio" || rtMeta["audio_recoverable"] === false) {
      containsUnrecoverableAudio = true;
    }
    if (rtMeta["fidelity"] === "pending_asr_transcript") {
      warnings.push(
        new HistoryFidelityWarning({
          code: "pending_asr_placeholder_in_history",
          message: `Message #${idx} had an unresolved ASR transcript placeholder.`,
          source_index: idx,
        }),
      );
    }
    if (interrupted) {
      warnings.push(
        new HistoryFidelityWarning({
          code: "interrupted_turn_in_history",
          message:
            `Assistant message #${idx} was interrupted during a previous realtime call` +
            (heardMs !== null ? ` (heard_audio_end_ms=${heardMs})` : "") +
            "; transcript may exceed what the user actually heard.",
          source_index: idx,
        }),
      );
    }

    if (role === "system") {
      let [text, imgCount] = content_text_and_image_count(msg["content"]);
      if (imgCount > 0) {
        mediaDegradedCount += imgCount;
        text = (text ? `${text}\n` : "") + `[${imgCount} image(s) omitted]`;
      }
      if (text.trim()) {
        items.push(new RealtimeHistoryMessage({ role: "system", text, source_index: idx }));
      }
      continue;
    }

    if (role === "user") {
      let [text, imgCount] = content_text_and_image_count(msg["content"]);
      let inlineImages: readonly string[] = [];
      if (imgCount > 0) {
        if (includeInlineImages) {
          const [inImgs, nonInline] = _extractInlineDataUriImages(msg["content"]);
          inlineImages = inImgs;
          if (nonInline > 0) {
            mediaDegradedCount += nonInline;
            text = (text ? `${text}\n` : "") + `[${nonInline} non-inline image(s) omitted]`;
          }
        } else {
          mediaDegradedCount += imgCount;
          text =
            (text ? `${text}\n` : "") +
            `[${imgCount} image(s) omitted in realtime text replay]`;
        }
      }
      const isExempt = cfg.user_soft_trim_exempt(msg);
      if (
        !isExempt &&
        cfg.user_msg_soft_trim_enabled &&
        text.length > cfg.user_latest_msg_min_chars
      ) {
        const trimmed = middle_omit_trim(text, cfg.user_latest_msg_min_chars);
        if (trimmed !== text) {
          trimmedCount += 1;
          text = trimmed;
        }
      }
      if (text || inlineImages.length > 0) {
        items.push(
          new RealtimeHistoryMessage({
            role: "user",
            text,
            images: inlineImages,
            source_index: idx,
            from_realtime_call_id: fromCallId,
          }),
        );
      }
      continue;
    }

    if (role === "assistant") {
      for (const rkey of ["reasoning_content", "thinking", "reasoning"]) {
        const rval = msg[rkey];
        if (typeof rval === "string" && rval.trim()) {
          reasoningOmittedCount += 1;
          break;
        }
      }
      let [text, imgCount] = content_text_and_image_count(msg["content"]);
      if (imgCount > 0) {
        mediaDegradedCount += imgCount;
        text = (text ? `${text}\n` : "") + `[${imgCount} image(s) omitted]`;
      }
      if (interrupted && text) {
        const suffix = heardMs !== null ? ` [interrupted at ${heardMs}ms]` : " [interrupted]";
        if (!text.endsWith(suffix)) {
          text += suffix;
        }
      }
      if (text) {
        items.push(
          new RealtimeHistoryMessage({
            role: "assistant",
            text,
            source_index: idx,
            from_realtime_call_id: fromCallId,
            interrupted,
            heard_audio_end_ms: heardMs,
          }),
        );
      }

      const toolCalls = _extractToolCalls(msg);
      if (toolCalls.length > 0 && includeToolHistory) {
        for (let [callId, toolName, argsStr] of toolCalls) {
          if (
            cfg.toolcall_args_soft_trim_enabled &&
            argsStr.length > cfg.toolcall_args_soft_trim_max_chars
          ) {
            argsStr = middle_omit_trim(argsStr, cfg.toolcall_args_soft_trim_max_chars);
            trimmedCount += 1;
          }
          seenCallIds.set(callId, toolName);
          items.push(
            new RealtimeHistoryToolCall({
              call_id: callId,
              name: toolName,
              arguments: argsStr,
              source_index: idx,
            }),
          );
        }
      }
      continue;
    }

    if (role === "tool") {
      if (!includeToolHistory) {
        continue;
      }
      const tcidRaw = msg["tool_call_id"];
      const callId = typeof tcidRaw === "string" && tcidRaw ? tcidRaw : "";
      if (!callId || !seenCallIds.has(callId)) {
        warnings.push(
          new HistoryFidelityWarning({
            code: "orphaned_tool_result_dropped",
            message: `Dropped orphaned tool result at message #${idx} (tool_call_id=${JSON.stringify(callId)}).`,
            source_index: idx,
          }),
        );
        continue;
      }
      const toolName = seenCallIds.get(callId)!;
      const rawOut = cfg.tool_content_to_raw_str(msg["content"]);
      const trimmedOut = cfg.soft_trim_tool_text(rawOut, { tool_name: toolName });
      if (trimmedOut !== rawOut) {
        trimmedCount += 1;
      }
      items.push(
        new RealtimeHistoryToolResult({
          call_id: callId,
          output: trimmedOut,
          tool_name: toolName,
          source_index: idx,
        }),
      );
      continue;
    }
  }

  if (maxHistoryChars > 0 && items.length > 0) {
    const units = _groupAtomicUnits(items);
    const unitWeights = units.map((u) => u.reduce((acc, it) => acc + _itemCharWeight(it), 0));
    let totalWeight = unitWeights.reduce((a, b) => a + b, 0);
    let droppedItems = 0;
    while (totalWeight > maxHistoryChars && units.length > 1) {
      const removed = units.shift()!;
      totalWeight -= unitWeights.shift()!;
      droppedItems += removed.length;
    }
    if (droppedItems > 0) {
      items = units.flat();
      const retainedTcIds = new Set<string>();
      for (const it of items) {
        if (it instanceof RealtimeHistoryToolCall) {
          retainedTcIds.add(it.call_id);
        }
      }
      const cleaned: RealtimeHistoryItem[] = [];
      let orphanedAfterTrim = 0;
      for (const it of items) {
        if (it instanceof RealtimeHistoryToolResult && !retainedTcIds.has(it.call_id)) {
          orphanedAfterTrim += 1;
          continue;
        }
        cleaned.push(it);
      }
      items = cleaned;
      if (orphanedAfterTrim > 0) {
        warnings.push(
          new HistoryFidelityWarning({
            code: "orphaned_tool_result_dropped",
            message: `Dropped ${orphanedAfterTrim} orphaned tool result(s) whose parent tool call was trimmed by max_history_chars.`,
            item_count: orphanedAfterTrim,
          }),
        );
      }
      warnings.push(
        new HistoryFidelityWarning({
          code: "content_trimmed",
          message: `Dropped ${droppedItems} oldest history item(s) to fit max_history_chars=${maxHistoryChars}.`,
          item_count: droppedItems,
        }),
      );
    }
  }

  const retainedCalls = new Map<string, RealtimeHistoryToolCall>();
  const retainedResults = new Set<string>();
  for (const it of items) {
    if (it instanceof RealtimeHistoryToolCall) {
      retainedCalls.set(it.call_id, it);
    } else if (it instanceof RealtimeHistoryToolResult) {
      retainedResults.add(it.call_id);
    }
  }
  const unansweredIds = Array.from(retainedCalls.keys()).filter((cid) => !retainedResults.has(cid));
  if (unansweredIds.length > 0) {
    const unansweredSet = new Set(unansweredIds);
    let actionNote: string;
    if (danglingPolicy === "synthesize_unknown" || danglingPolicy === "synthesize_abort") {
      const repaired: RealtimeHistoryItem[] = [];
      for (const it of items) {
        repaired.push(it);
        if (it instanceof RealtimeHistoryToolCall && unansweredSet.has(it.call_id)) {
          repaired.push(
            new RealtimeHistoryToolResult({
              call_id: it.call_id,
              output: JSON.stringify({
                status: "unknown",
                execution_status: "unknown",
                delivery_status: "unknown",
                cancelled: false,
                retry_safe: false,
                reason: "unanswered_in_prior_history",
                tool_name: it.name,
                note:
                  "No tool result was recorded in prior session history. " +
                  "Execution status is unknown; do not assume cancellation " +
                  "succeeded or blindly re-execute.",
              }),
              tool_name: it.name,
              source_index: it.source_index,
            }),
          );
        }
      }
      items = repaired;
      actionNote =
        "paired with status='unknown' (cancelled=False, retry_safe=False) " +
        "tool output to prevent protocol errors or blind re-execution";
    } else if (danglingPolicy === "drop") {
      items = items.filter(
        (it) => !(it instanceof RealtimeHistoryToolCall && unansweredSet.has(it.call_id)),
      );
      actionNote = "dropped from history seed";
    } else {
      actionNote = "retained as-is; realtime models may reject dangling function_call items";
    }
    warnings.push(
      new HistoryFidelityWarning({
        code: "unanswered_tool_call_detected",
        message: `Historical window contained ${unansweredIds.length} unanswered tool call(s) (${unansweredIds.slice(0, 4).join(", ")}); ${actionNote}.`,
        item_count: unansweredIds.length,
      }),
    );
  }

  if (containsUnrecoverableAudio) {
    warnings.push(
      new HistoryFidelityWarning({
        code: "audio_not_recoverable",
        message:
          "Prior realtime call turns are replayed from text transcripts only; " +
          "original user/assistant audio waveforms and prosody are not recoverable.",
      }),
    );
  }
  if (items.some((it) => it instanceof RealtimeHistoryMessage && it.role === "assistant")) {
    warnings.push(
      new HistoryFidelityWarning({
        code: "assistant_audio_not_replayable",
        message:
          "Historical assistant replies are injected as text only; assistant audio replay is unsupported.",
      }),
    );
  }
  if (reasoningOmittedCount > 0) {
    warnings.push(
      new HistoryFidelityWarning({
        code: "reasoning_omitted",
        message: `Omitted reasoning traces from ${reasoningOmittedCount} assistant message(s).`,
        item_count: reasoningOmittedCount,
      }),
    );
  }
  if (mediaDegradedCount > 0) {
    warnings.push(
      new HistoryFidelityWarning({
        code: "media_degraded",
        message: `Replaced ${mediaDegradedCount} image/media block(s) with text placeholders.`,
        item_count: mediaDegradedCount,
      }),
    );
  }
  if (trimmedCount > 0) {
    warnings.push(
      new HistoryFidelityWarning({
        code: "content_trimmed",
        message: `Soft-trimmed ${trimmedCount} long message/tool field(s) for realtime context budget.`,
        item_count: trimmedCount,
      }),
    );
  }

  const lossless = warnings.length === 0 && !containsUnrecoverableAudio;
  return new RealtimeHistorySeed({
    summary_text: summaryText,
    summary_covers_exclusive_end: coversEnd,
    items,
    total_source_messages: total,
    included_start_index: start,
    warnings,
    lossless,
    contains_unrecoverable_audio: containsUnrecoverableAudio,
  });
}

export function format_history_as_instructions(
  seed: RealtimeHistorySeed,
  options: { base_instructions?: string; include_items?: boolean } = {},
): string {
  const baseInstructions = options.base_instructions ?? "";
  const includeItems = options.include_items ?? true;
  const sections: string[] = [];
  if (baseInstructions.trim()) {
    sections.push(baseInstructions.trim());
  }
  if (seed.summary_text) {
    sections.push(
      "[Prior conversation summary — reference context only]\n" + seed.summary_text.trim(),
    );
  }
  if (includeItems && seed.items.length > 0) {
    const lines: string[] = [
      "[Recent conversation history — already completed turns; do NOT re-execute historical tool calls]",
    ];
    for (const item of seed.items) {
      if (item instanceof RealtimeHistoryMessage) {
        let tag = item.role.toUpperCase();
        if (item.interrupted) {
          tag += " (INTERRUPTED)";
        }
        let body = item.text;
        if (item.images.length > 0) {
          const imgNote = `[${item.images.length} image(s) omitted in instructions context]`;
          body = `${body} ${imgNote}`.trim();
        }
        lines.push(`${tag}: ${body}`);
      } else if (item instanceof RealtimeHistoryToolCall) {
        lines.push(`ASSISTANT_TOOL_CALL [id=${item.call_id}, name=${item.name}]: ${item.arguments}`);
      } else {
        let label = `id=${item.call_id}`;
        if (item.tool_name) {
          label += `, name=${item.tool_name}`;
        }
        lines.push(`TOOL_RESULT [${label}]: ${item.output}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

export function make_realtime_external_id(call_id: string, item_id: string): string {
  return `rt:${call_id}:${item_id}`;
}

export function make_user_audio_placeholder_message(options: {
  call_id: string;
  item_id: string;
  previous_item_id?: string | null;
}): MessageDict {
  return {
    role: "user",
    content: "",
    external_id: make_realtime_external_id(options.call_id, options.item_id),
    [REALTIME_META_KEY]: {
      call_id: options.call_id,
      item_id: options.item_id,
      previous_item_id: options.previous_item_id ?? null,
      modality: "audio",
      fidelity: "pending_asr_transcript",
      audio_recoverable: false,
    },
  };
}

export function make_user_transcript_message(
  transcript: string,
  options: {
    call_id: string;
    item_id?: string | null;
    previous_item_id?: string | null;
    modality?: "audio" | "text" | "image";
    fidelity?: WriteBackFidelity;
  },
): MessageDict {
  const msg: MessageDict = {
    role: "user",
    content: transcript,
    [REALTIME_META_KEY]: {
      call_id: options.call_id,
      item_id: options.item_id ?? null,
      previous_item_id: options.previous_item_id ?? null,
      modality: options.modality ?? "audio",
      fidelity: options.fidelity ?? "asr_transcript_only",
      audio_recoverable: false,
    },
  };
  if (options.item_id) {
    msg["external_id"] = make_realtime_external_id(options.call_id, options.item_id);
  }
  return msg;
}

export function make_assistant_transcript_message(
  text: string,
  options: {
    call_id: string;
    item_id?: string | null;
    response_id?: string | null;
    modality?: "audio" | "text";
    fidelity?: WriteBackFidelity;
    interrupted?: boolean;
    heard_audio_end_ms?: number | null;
    transcript_may_exceed_heard_audio?: boolean;
  },
): MessageDict {
  const meta: Record<string, unknown> = {
    call_id: options.call_id,
    item_id: options.item_id ?? null,
    response_id: options.response_id ?? null,
    modality: options.modality ?? "audio",
    fidelity: options.fidelity ?? "assistant_transcript_only",
    interrupted: options.interrupted ?? false,
    audio_recoverable: false,
  };
  if (options.heard_audio_end_ms !== undefined && options.heard_audio_end_ms !== null) {
    meta["heard_audio_end_ms"] = options.heard_audio_end_ms;
  }
  if (options.transcript_may_exceed_heard_audio) {
    meta["transcript_may_exceed_heard_audio"] = true;
  }
  const msg: MessageDict = {
    role: "assistant",
    content: text,
    [REALTIME_META_KEY]: meta,
  };
  if (options.item_id) {
    msg["external_id"] = make_realtime_external_id(options.call_id, options.item_id);
  }
  return msg;
}

export function make_assistant_tool_calls_message(
  calls: ReadonlyArray<ToolCall>,
  options: {
    call_id: string;
    response_id?: string | null;
    content?: string | null;
    batch_id?: string | null;
  },
): MessageDict {
  const extKey =
    options.batch_id || options.response_id || (calls.length > 0 && calls[0]!.id ? calls[0]!.id : "tc");
  return {
    role: "assistant",
    content: options.content ?? null,
    tool_calls: calls.map((c) => tool_call_to_openai(c)),
    external_id: make_realtime_external_id(options.call_id, `tc:${extKey}`),
    [REALTIME_META_KEY]: {
      call_id: options.call_id,
      response_id: options.response_id ?? null,
      modality: "tool_call",
      fidelity: "exact_structured",
      audio_recoverable: false,
    },
  };
}

export function make_tool_result_message(
  tool_call_id: string,
  output: unknown,
  options: {
    call_id: string;
    tool_name?: string | null;
    ok?: boolean | null;
    fidelity?: WriteBackFidelity;
  },
): MessageDict {
  return {
    role: "tool",
    tool_call_id,
    content: result_to_content(output),
    external_id: make_realtime_external_id(options.call_id, `tr:${tool_call_id}`),
    [REALTIME_META_KEY]: {
      call_id: options.call_id,
      tool_name: options.tool_name ?? null,
      ok: options.ok === undefined ? true : options.ok,
      modality: "tool_result",
      fidelity: options.fidelity ?? "exact_structured",
      audio_recoverable: false,
    },
  };
}

export function tool_call_from_realtime(call_id: string, name: string, arguments_: string): ToolCall {
  return new ToolCall({ id: call_id, function: new ToolFunction(name, arguments_) });
}
