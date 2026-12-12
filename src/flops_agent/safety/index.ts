/**
 * Safety review: classification and gating for dangerous operations.
 */
export {
  Verdict,
  VerdictHelper,
  parse_verdict,
  Rule,
  Review,
  scan,
  fallback_decision,
} from "./inspector.js";
export type { Inspector, InspectorReviewOptions, RuleOptions, ReviewOptions } from "./inspector.js";
