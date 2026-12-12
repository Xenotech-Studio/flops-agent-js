/**
 * Built-in `ask_user_question` tool.
 *
 * Mirror of Python `flops_agent/tools/ask_user.py`.
 */
import { InteractionRequest } from "../engine/interaction.js";
import { DEFAULT_REGISTRY, type ToolContext, type ToolRegistry } from "./registry.js";

export const ASK_USER_QUESTION_DEF: Record<string, unknown> = {
  type: "function",
  function: {
    name: "ask_user_question",
    description:
      "Ask one or more questions with explicit choices. The turn pauses for the user's selection, which returns as answers before execution continues.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          description:
            "One to four questions. Each has question, header, multiSelect, and two to four {label, description} options.",
          items: {
            type: "object",
            properties: {
              question: { type: "string" },
              header: { type: "string" },
              multiSelect: { type: "boolean" },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  required: ["label"],
                },
              },
            },
            required: ["question", "options"],
          },
        },
      },
      required: ["questions"],
    },
  },
};

export const MAX_QUESTIONS = 4;
export const MAX_OPTIONS = 6;

export interface NormalizedQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: Array<{ label: string; description: string }>;
}

export function normalize_questions(arguments_: unknown): NormalizedQuestion[] {
  const out: NormalizedQuestion[] = [];
  const raw =
    arguments_ !== null && typeof arguments_ === "object" && !Array.isArray(arguments_)
      ? (arguments_ as Record<string, unknown>)["questions"]
      : null;
  if (!Array.isArray(raw)) {
    return out;
  }
  for (const q_raw of raw.slice(0, MAX_QUESTIONS)) {
    if (!q_raw || typeof q_raw !== "object" || Array.isArray(q_raw)) {
      continue;
    }
    const q = q_raw as Record<string, unknown>;
    const qtext = String(q["question"] ?? "").trim();
    if (!qtext) {
      continue;
    }
    const opts: Array<{ label: string; description: string }> = [];
    const rawOpts = Array.isArray(q["options"]) ? q["options"] : [];
    for (const o of rawOpts.slice(0, MAX_OPTIONS)) {
      if (o && typeof o === "object" && !Array.isArray(o)) {
        const od = o as Record<string, unknown>;
        const label = String(od["label"] ?? "").trim();
        if (label) {
          opts.push({
            label,
            description: String(od["description"] ?? "").trim(),
          });
        }
      } else if (typeof o === "string" && o.trim()) {
        opts.push({ label: o.trim(), description: "" });
      }
    }
    out.push({
      question: qtext,
      header: String(q["header"] ?? "").trim().slice(0, 16),
      multiSelect: Boolean(q["multiSelect"]),
      options: opts,
    });
  }
  return out;
}

async function _ask(arguments_: Record<string, unknown>, _ctx: ToolContext): Promise<unknown> {
  const qs = normalize_questions(arguments_);
  if (qs.length === 0) {
    return {
      success: false,
      error:
        "ask_user_question requires questions:[{question, options:[{label, description}], multiSelect}] (one to four questions, each with two to four options)",
    };
  }
  return new InteractionRequest("ask_user_question", { questions: qs });
}

export function register_ask_user_question(
  registry: ToolRegistry | null = null,
  options?: { tool_def?: Record<string, unknown> | null },
): void {
  const reg = registry ?? DEFAULT_REGISTRY;
  reg.register_tool("/tools", "ask_user_question", options?.tool_def ?? ASK_USER_QUESTION_DEF);
  reg.register_unified_handler("/tools", "ask_user_question", _ask);
}
