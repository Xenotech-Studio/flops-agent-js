/**
 * Normalize tool shapes: callables to OpenAI schemas; calls and results to history values.
 *
 * Mirror of Python `flops_agent/tools/schema.py`.
 */
import {
  type OpenAIToolCall,
  type ToolArguments,
  ToolCall,
  ToolFunction,
} from "../entities/contracts.js";

function _object_mapping(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyCallable = (...args: any[]) => unknown;

/**
 * Split `tools` into `[LLM schemas, name -> callable map]`.
 *
 * Each item may be a bare function (schema derived from its parameter names),
 * a raw OpenAI tool schema object, or `{ schema: <schema>, fn: <callable> }`.
 */
export function normalize_tools(
  tools: ReadonlyArray<unknown>,
): [Array<Record<string, unknown>>, Record<string, AnyCallable>] {
  const schemas: Array<Record<string, unknown>> = [];
  const fn_map: Record<string, AnyCallable> = {};
  for (const t of tools) {
    if (typeof t === "function") {
      const fn = t as AnyCallable;
      const name = fn.name || "tool";
      schemas.push(schema_from_callable(fn, name));
      fn_map[name] = fn;
    } else if (t !== null && typeof t === "object" && !Array.isArray(t)) {
      const t_dict = t as Record<string, unknown>;
      const schema =
        t_dict["schema"] && typeof t_dict["schema"] === "object" && !Array.isArray(t_dict["schema"])
          ? (t_dict["schema"] as Record<string, unknown>)
          : t_dict;
      schemas.push(schema);
      const fn = typeof t_dict["fn"] === "function" ? (t_dict["fn"] as AnyCallable) : null;
      const fnObj =
        schema["function"] && typeof schema["function"] === "object" && !Array.isArray(schema["function"])
          ? (schema["function"] as Record<string, unknown>)
          : {};
      const name =
        (typeof fnObj["name"] === "string" && fnObj["name"] ? fnObj["name"] : null) ||
        (fn && fn.name ? fn.name : null);
      if (fn !== null && name) {
        fn_map[name] = fn;
      }
    }
  }
  return [schemas, fn_map];
}

export interface ParsedCallableSignature {
  kind: "empty" | "destructured" | "positional";
  params: Array<{ name: string; has_default: boolean; is_rest: boolean }>;
  has_object_rest: boolean;
}

function _splitTopLevelComma(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inStr: string | null = null;
  let cur = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inStr) {
      cur += ch;
      if (ch === "\\" && i + 1 < input.length) {
        cur += input[++i]!;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inStr = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      cur += ch;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      cur += ch;
    } else if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) {
    out.push(cur.trim());
  }
  return out;
}

/**
 * Parse a JS function's parameter header (comments/defaults ignored cleanly).
 */
export function parse_callable_signature(fn: AnyCallable): ParsedCallableSignature {
  const src = Function.prototype.toString.call(fn).trim();
  // Check bare single-parameter arrow function FIRST (e.g. `city => helper(a, b)`)
  // so `indexOf("(")` never captures parentheses inside the function body!
  const arrowSingle = src.match(/^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/);
  if (arrowSingle && arrowSingle[1]) {
    return {
      kind: "positional",
      params: [{ name: arrowSingle[1], has_default: false, is_rest: false }],
      has_object_rest: false,
    };
  }

  let paramStr = "";
  const openIdx = src.indexOf("(");
  if (openIdx >= 0) {
    // Match the balanced closing parenthesis for the parameter list only (never body).
    let depth = 0;
    let inStr: string | null = null;
    let inLineComment = false;
    let inBlockComment = false;
    let closeIdx = -1;
    for (let i = openIdx; i < src.length; i++) {
      const ch = src[i]!;
      const next = src[i + 1] ?? "";
      if (inLineComment) {
        if (ch === "\n") inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (inStr) {
        if (ch === "\\") {
          i++;
        } else if (ch === inStr) {
          inStr = null;
        }
        continue;
      }
      if (ch === "/" && next === "/") {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        inStr = ch;
        continue;
      }
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx > openIdx) {
      paramStr = src.slice(openIdx + 1, closeIdx);
    }
  } else {
    return { kind: "empty", params: [], has_object_rest: false };
  }

  const cleaned = paramStr.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").trim();
  if (!cleaned) {
    return { kind: "empty", params: [], has_object_rest: false };
  }

  const parts = _splitTopLevelComma(cleaned);

  // First parameter is destructured `{ a, b = 1, ...rest } = {}`
  if (parts[0] && parts[0].startsWith("{")) {
    const out: Array<{ name: string; has_default: boolean; is_rest: boolean }> = [];
    let has_object_rest = false;
    // Find the matching closing `}` of the outer destructuring pattern (never greedily match into `= { ... }`)
    const firstPart = parts[0];
    let depth = 0;
    let inStr: string | null = null;
    let closeBrace = -1;
    for (let i = 0; i < firstPart.length; i++) {
      const ch = firstPart[i]!;
      if (inStr) {
        if (ch === "\\" && i + 1 < firstPart.length) {
          i += 1;
        } else if (ch === inStr) {
          inStr = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        inStr = ch;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    const inner = closeBrace > 0 ? firstPart.slice(1, closeBrace) : "";
    if (inner) {
      const keys = _splitTopLevelComma(inner);
      for (const kt of keys) {
        if (!kt) continue;
        if (kt.startsWith("...")) {
          has_object_rest = true;
          continue;
        }
        // Find top-level `=` (depth 0, outside strings) so nested defaults like `{ x = 1 }` don't corrupt LHS
        let eqIdx = -1;
        let d = 0;
        let s: string | null = null;
        for (let i = 0; i < kt.length; i++) {
          const ch = kt[i]!;
          if (s) {
            if (ch === "\\" && i + 1 < kt.length) i += 1;
            else if (ch === s) s = null;
            continue;
          }
          if (ch === "'" || ch === '"' || ch === "`") s = ch;
          else if (ch === "(" || ch === "[" || ch === "{") d += 1;
          else if (ch === ")" || ch === "]" || ch === "}") d -= 1;
          else if (ch === "=" && d === 0) {
            eqIdx = i;
            break;
          }
        }
        const has_default = eqIdx >= 0;
        const lhs = (has_default ? kt.slice(0, eqIdx) : kt).trim();
        const colonIdx = lhs.indexOf(":");
        const keyName = (colonIdx >= 0 ? lhs.slice(0, colonIdx) : lhs).trim();
        if (/^[A-Za-z_$][\w$]*$/.test(keyName)) {
          out.push({ name: keyName, has_default, is_rest: false });
        }
      }
    }
    return { kind: "destructured", params: out, has_object_rest };
  }

  const out: Array<{ name: string; has_default: boolean; is_rest: boolean }> = [];
  for (const p of parts) {
    if (!p) continue;
    if (p.startsWith("...")) {
      out.push({ name: p.slice(3).trim(), has_default: true, is_rest: true });
      continue;
    }
    const eqIdx = p.indexOf("=");
    const has_default = eqIdx >= 0;
    const rawName = (has_default ? p.slice(0, eqIdx) : p).trim();
    if (/^[A-Za-z_$][\w$]*$/.test(rawName)) {
      out.push({ name: rawName, has_default, is_rest: false });
    }
  }
  return { kind: "positional", params: out, has_object_rest: false };
}

/**
 * Extract parameter names and default flags from a JS function's source string.
 * (JS runtime adaptation of Python's `inspect.signature(fn)`.)
 */
export function extract_function_params(fn: AnyCallable): Array<{ name: string; has_default: boolean; is_rest: boolean }> {
  return parse_callable_signature(fn).params;
}

/** Minimal OpenAI tool schema from a callable's signature (params as strings). */
export function schema_from_callable(fn: AnyCallable, name: string): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  try {
    const params = extract_function_params(fn);
    for (const p of params) {
      if (p.is_rest) {
        continue;
      }
      props[p.name] = { type: "string" };
      if (!p.has_default) {
        required.push(p.name);
      }
    }
  } catch {
    // ignore unparseable signatures
  }
  const doc = typeof (fn as { description?: unknown }).description === "string"
    ? String((fn as { description?: unknown }).description).trim()
    : "";
  return {
    type: "function",
    function: {
      name,
      description: doc,
      parameters: { type: "object", properties: props, required },
    },
  };
}

/** Convert an OpenAI tool_call history dict into the loop's call object. */
export function tool_call_from_dict(d: Readonly<Record<string, unknown>>): ToolCall {
  const fn = _object_mapping(d["function"]);
  let args = fn["arguments"];
  if (typeof args !== "string") {
    args = args ? JSON.stringify(args) : "{}";
  }
  const raw_id = d["id"];
  return new ToolCall({
    id: typeof raw_id === "string" ? raw_id : null,
    function: new ToolFunction(String(fn["name"] ?? ""), args as string),
  });
}

/** Convert a call accumulated from the stream into an OpenAI tool_call history dict. */
export function tool_call_to_openai(tc: ToolCall): OpenAIToolCall {
  return {
    id: tc.id ?? null,
    type: "function",
    function: { name: tc.function.name, arguments: tc.function.arguments },
  };
}

/** Convert a tool return value to message content (strings unchanged; everything else JSON). */
export function result_to_content(result: unknown): string {
  if (typeof result === "string") {
    return result;
  }
  try {
    const json = JSON.stringify(result);
    return json !== undefined ? json : String(result);
  } catch {
    return String(result);
  }
}

// ── Tool arguments: parsing and repair ───────────────────────────────────────

export const FAIL_NOT_OBJECT = "not_object";
export const FAIL_INVALID_JSON = "invalid_json";
export const FAIL_TRUNCATED = "truncated";

export interface ParsedArgumentsOptions {
  ok?: boolean;
  fail_kind?: string;
  error?: string;
  repaired?: boolean;
}

export class ParsedArguments {
  arguments: ToolArguments;
  ok: boolean;
  fail_kind: string;
  error: string;
  repaired: boolean;

  constructor(arguments_: ToolArguments, options: ParsedArgumentsOptions = {}) {
    this.arguments = arguments_;
    this.ok = options.ok ?? true;
    this.fail_kind = options.fail_kind ?? "";
    this.error = options.error ?? "";
    this.repaired = options.repaired ?? false;
  }
}

/**
 * Convert `function.arguments` to an argument dict, with a failure classification.
 */
export function parse_tool_arguments(raw: unknown): ParsedArguments {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return new ParsedArguments({ ...(raw as ToolArguments) });
  }
  if (raw === null || raw === undefined) {
    return new ParsedArguments({});
  }
  if (typeof raw !== "string") {
    const typeName = Array.isArray(raw) ? "list" : typeof raw;
    return new ParsedArguments({}, { ok: false, fail_kind: FAIL_NOT_OBJECT, error: `arguments is ${typeName}` });
  }
  const text = raw.trim();
  if (!text) {
    return new ParsedArguments({});
  }
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (exc) {
    const errMsg = exc instanceof Error ? exc.message : String(exc);
    const repaired = repair_unquoted_json_values(text);
    if (repaired !== null) {
      let fixed: unknown = null;
      try {
        fixed = JSON.parse(repaired);
      } catch {
        fixed = null;
      }
      if (fixed !== null && typeof fixed === "object" && !Array.isArray(fixed)) {
        return new ParsedArguments(fixed as ToolArguments, { error: errMsg, repaired: true });
      }
    }
    const kind = json_brackets_balanced(text) ? FAIL_INVALID_JSON : FAIL_TRUNCATED;
    return new ParsedArguments({}, { ok: false, fail_kind: kind, error: errMsg });
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return new ParsedArguments({}, { ok: false, fail_kind: FAIL_NOT_OBJECT, error: "arguments is not a JSON object" });
  }
  return new ParsedArguments(obj as ToolArguments);
}

/** Roughly determine whether `{}` / `[]` delimiters balance, ignoring strings. */
export function json_brackets_balanced(s: string): boolean {
  let depth = 0;
  let in_str = false;
  let esc = false;
  for (const ch of s) {
    if (in_str) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        in_str = false;
      }
      continue;
    }
    if (ch === '"') {
      in_str = true;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0 && !in_str;
}

const _VALUE_START = new Set('"{[-0123456789tfn');

/** Best-effort repair by quoting bare string values after object colons. */
export function repair_unquoted_json_values(s: string): string | null {
  if (!s || !s.includes(":")) {
    return null;
  }
  const out: string[] = [];
  let i = 0;
  const n = s.length;
  let in_str = false;
  let esc = false;
  let repaired = false;
  while (i < n) {
    const ch = s[i]!;
    if (in_str) {
      out.push(ch);
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        in_str = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      in_str = true;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch !== ":") {
      out.push(ch);
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
    let j = i;
    while (j < n && (s[j] === " " || s[j] === "\t" || s[j] === "\r" || s[j] === "\n")) {
      out.push(s[j]!);
      j += 1;
    }
    if (j >= n) {
      i = j;
      break;
    }
    if (_VALUE_START.has(s[j]!)) {
      i = j;
      continue;
    }
    let k = j;
    while (k < n && s[k] !== "," && s[k] !== "}" && s[k] !== "]") {
      k += 1;
    }
    const rawSlice = s.slice(j, k);
    const bare = rawSlice.replace(/\s+$/, "");
    const trailing_ws = rawSlice.slice(bare.length);
    const escaped = bare
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n")
      .replace(/\t/g, "\\t");
    out.push('"' + escaped + '"' + trailing_ws);
    repaired = true;
    i = k;
  }
  if (!repaired) {
    return null;
  }
  const candidate = out.join("");
  try {
    const obj = JSON.parse(candidate);
    return obj !== null && typeof obj === "object" && !Array.isArray(obj) ? candidate : null;
  } catch {
    return null;
  }
}
