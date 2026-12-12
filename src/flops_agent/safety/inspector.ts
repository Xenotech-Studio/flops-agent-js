/**
 * Command safety review for executable work on a user's machine.
 *
 * Mirror of Python `flops_agent/safety/inspector.py`.
 */

export enum Verdict {
  ALLOW = "allow",
  NEED_CONFIRM = "need_confirm_after_warning",
  WITHDRAW = "withdraw_and_rethink",
  DANGEROUS = "dangerous_without_confirm",
}

const VALID_VERDICTS = new Set<string>(Object.values(Verdict));

export function parse_verdict(raw: unknown): Verdict {
  const normalized = String(raw ?? "").trim();
  if (VALID_VERDICTS.has(normalized)) {
    return normalized as Verdict;
  }
  return Verdict.NEED_CONFIRM;
}

// Attach static-style parse helper mirroring Python Verdict.parse(raw)
export const VerdictHelper = Object.assign(Verdict, {
  parse: parse_verdict,
});

export interface RuleOptions {
  id: string;
  pattern: string;
  label: string;
  risk?: string;
}

export class Rule {
  id: string;
  pattern: string;
  label: string;
  risk: string;

  constructor(
    idOrOptions: string | RuleOptions,
    pattern?: string,
    label?: string,
    risk: string = "medium",
  ) {
    if (typeof idOrOptions === "object" && idOrOptions !== null) {
      this.id = idOrOptions.id;
      this.pattern = idOrOptions.pattern;
      this.label = idOrOptions.label;
      this.risk = idOrOptions.risk ?? "medium";
    } else {
      this.id = idOrOptions;
      this.pattern = pattern ?? "";
      this.label = label ?? "";
      this.risk = risk;
    }
  }
}

export interface ReviewOptions {
  verdict: Verdict;
  reason?: string;
  advice?: string;
  matched?: Array<Record<string, unknown>>;
  command?: string;
  raw?: Record<string, unknown> | null;
}

export class Review {
  verdict: Verdict;
  reason: string;
  advice: string;
  matched: Array<Record<string, unknown>>;
  command: string;
  raw: Record<string, unknown> | null;

  constructor(verdictOrOptions: Verdict | ReviewOptions, options: Omit<ReviewOptions, "verdict"> = {}) {
    if (typeof verdictOrOptions === "object" && verdictOrOptions !== null) {
      this.verdict = verdictOrOptions.verdict;
      this.reason = verdictOrOptions.reason ?? "";
      this.advice = verdictOrOptions.advice ?? "";
      this.matched = verdictOrOptions.matched ? [...verdictOrOptions.matched] : [];
      this.command = verdictOrOptions.command ?? "";
      this.raw = verdictOrOptions.raw ?? null;
    } else {
      this.verdict = verdictOrOptions;
      this.reason = options.reason ?? "";
      this.advice = options.advice ?? "";
      this.matched = options.matched ? [...options.matched] : [];
      this.command = options.command ?? "";
      this.raw = options.raw ?? null;
    }
  }

  get allowed(): boolean {
    return this.verdict === Verdict.ALLOW;
  }

  get needs_user(): boolean {
    return this.verdict === Verdict.NEED_CONFIRM;
  }
}

export interface InspectorReviewOptions {
  cwd?: string;
  matched?: Array<Record<string, unknown>> | null;
  context?: unknown;
}

export interface Inspector {
  review(command: string, options?: InspectorReviewOptions): Review;
}

/** Scan a command against rules and return matches, tolerating bad regexes. */
export function scan(command: string, rules: ReadonlyArray<Rule | Record<string, unknown>>): Array<Record<string, unknown>> {
  const matched: Array<Record<string, unknown>> = [];
  const text = (command || "").trim();
  if (!text) {
    return matched;
  }
  for (const rule of rules || []) {
    if (!rule || typeof rule !== "object") {
      continue;
    }
    const isRuleInstance = rule instanceof Rule;
    const ruleDict = rule as Record<string, unknown>;
    const pattern = isRuleInstance ? rule.pattern : ruleDict["pattern"];
    if (!pattern) {
      continue;
    }
    try {
      const re = new RegExp(String(pattern), "i");
      if (!re.test(text)) {
        continue;
      }
    } catch {
      continue; // Skip bad regex without disabling other rules.
    }
    if (isRuleInstance) {
      matched.push({
        id: rule.id,
        label: rule.label,
        risk: rule.risk,
        pattern: rule.pattern,
      });
    } else {
      matched.push({
        id: String(ruleDict["id"] ?? ""),
        label: String(ruleDict["label"] ?? ""),
        risk: String(ruleDict["risk"] ?? "medium"),
        pattern: String(pattern),
      });
    }
  }
  return matched;
}

/** Return the conservative outcome when inspection is unavailable. */
export function fallback_decision(
  command: string,
  matched: ReadonlyArray<Record<string, unknown>>,
  reason: string,
): Review {
  return new Review({
    verdict: Verdict.NEED_CONFIRM,
    reason: reason || "Safety review is unavailable; confirmation is required as a precaution.",
    advice: "Confirm the command's scope and impact before deciding whether to execute it.",
    matched: [...(matched || [])],
    command,
  });
}
