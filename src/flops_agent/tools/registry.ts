/**
 * Tool registry -- a catalog of tools grouped by path (protocol layer / framework).
 *
 * Mirror of Python `flops_agent/tools/registry.py`.
 */
import type { DispatchRecord, ToolArguments, ToolCall, ToolOutcome } from "../entities/contracts.js";
import { type AnyCallable, parse_callable_signature } from "./schema.js";

export const ROUTE_EXECUTOR = "executor";

export type UnifiedToolHandler = (arguments_: Record<string, unknown>, ctx: ToolContext) => Promise<unknown> | unknown;

export interface ToolContextOptions {
  user_id: string;
  session_id: string;
  function_name: string;
  tool_domains: string[];
  client_ip?: string | null;
  stream_sink?: ((delta: Record<string, unknown>) => void) | null;
  authorization?: string | null;
  request_id?: string | null;
  registry?: ToolRegistry | null;
  session?: unknown;
  runtime?: unknown;
  run_id?: string | null;
  tool_call_id?: string | null;
  resume_of?: DispatchRecord | null;
}

export class ToolContext {
  user_id: string;
  session_id: string;
  function_name: string;
  tool_domains: string[];
  client_ip: string | null;
  stream_sink: ((delta: Record<string, unknown>) => void) | null;
  authorization: string | null;
  request_id: string | null;
  registry: ToolRegistry | null;
  session: unknown;
  runtime: unknown;
  run_id: string | null;
  tool_call_id: string | null;
  resume_of: DispatchRecord | null;

  constructor(options: ToolContextOptions) {
    this.user_id = options.user_id;
    this.session_id = options.session_id;
    this.function_name = options.function_name;
    this.tool_domains = options.tool_domains;
    this.client_ip = options.client_ip ?? null;
    this.stream_sink = options.stream_sink ?? null;
    this.authorization = options.authorization ?? null;
    this.request_id = options.request_id ?? null;
    this.registry = options.registry ?? null;
    this.session = options.session ?? null;
    this.runtime = options.runtime ?? null;
    this.run_id = options.run_id ?? null;
    this.tool_call_id = options.tool_call_id ?? null;
    this.resume_of = options.resume_of ?? null;
  }

  record_dispatch(fields: Record<string, unknown>): void {
    const rt = this.runtime as {
      run_store?: { record_dispatch?: (rid: string, tcid: string, rec: Record<string, unknown>) => unknown };
    } | null;
    const store = rt ? rt.run_store : null;
    const recorder = store && typeof store.record_dispatch === "function" ? store.record_dispatch.bind(store) : null;
    if (!recorder || !this.run_id || !this.tool_call_id) {
      return;
    }
    const rid = this.run_id;
    const tcid = this.tool_call_id;
    try {
      const res = recorder(rid, tcid, { ...fields });
      if (res && (typeof res === "object" || typeof res === "function") && typeof (res as PromiseLike<unknown>).then === "function") {
        Promise.resolve(res).catch((err) => {
          console.warn(`record_dispatch failed run=${rid} call=${tcid}`, err);
        });
      }
    } catch (err) {
      console.warn(`record_dispatch failed run=${rid} call=${tcid}`, err);
    }
  }
}

const _OBJECT_ARG_NAMES = new Set<string>([
  "args",
  "arguments_",
  "params",
  "kwargs",
  "input",
  "payload",
  "opts",
  "options",
  "_args",
  "_",
]);
const _CTX_ARG_NAMES = new Set<string>(["ctx", "context", "_ctx", "_context"]);

/**
 * Wrap a business handler into the unified `(arguments, ctx)` signature.
 *
 * Supports destructured JS/TS handlers `({ city, unit = "celsius" }, ctx) => ...`,
 * object-bag handlers `(args, ctx) => ...`, and positional Python-style handlers
 * `function get_weather(city, unit = "celsius") { ... }`.
 * `stream_sink` is injected ONLY when declared in the parameter signature.
 */
export function kwargs_adapter(fn: AnyCallable): UnifiedToolHandler {
  const sig = parse_callable_signature(fn);
  const declaredNames = new Set(sig.params.map((p) => p.name));
  const acceptsStreamSink = declaredNames.has("stream_sink") || sig.has_object_rest;
  const alwaysObjectBag =
    sig.kind === "empty" ||
    sig.kind === "destructured" ||
    (sig.kind === "positional" && sig.params.length === 1 && sig.params[0]!.is_rest);

  return async (arguments_: Record<string, unknown>, ctx: ToolContext): Promise<unknown> => {
    let result: unknown;
    if (arguments_ !== null && typeof arguments_ === "object" && !Array.isArray(arguments_)) {
      // Only treat positional `(args)` / `(args, ctx)` as an object bag when the caller's
      // arguments dict does NOT directly name that parameter (so `function echoInput(input)`
      // receives `arguments_.input` = "hello" while `function echo_keys(args)` called with
      // `{ x: 1 }` receives the object bag `{ x: 1 }`!).
      const firstParam = sig.params[0];
      const secondParam = sig.params[1];
      const firstDirectlyNamed =
        firstParam !== undefined &&
        !firstParam.is_rest &&
        Object.prototype.hasOwnProperty.call(arguments_, firstParam.name);
      const argKeys = Object.keys(arguments_);
      const singleDefaultEmptyCall =
        sig.kind === "positional" &&
        sig.params.length === 1 &&
        firstParam !== undefined &&
        firstParam.has_default &&
        argKeys.length === 0;
      const positionalObjectBag =
        !firstDirectlyNamed &&
        !singleDefaultEmptyCall &&
        sig.kind === "positional" &&
        ((sig.params.length === 1 && _OBJECT_ARG_NAMES.has(firstParam!.name)) ||
          (sig.params.length === 2 &&
            (_OBJECT_ARG_NAMES.has(firstParam!.name) || _CTX_ARG_NAMES.has(secondParam!.name))));

      if (alwaysObjectBag || positionalObjectBag) {
        const kwargs: Record<string, unknown> = { ...arguments_ };
        if (ctx.stream_sink !== null && acceptsStreamSink) {
          kwargs["stream_sink"] = ctx.stream_sink;
        }
        result = fn(kwargs, ctx);
      } else {
        const nonCtxParams = sig.params.filter((p) => !p.is_rest);
        const anyMatched = nonCtxParams.some(
          (p) =>
            Object.prototype.hasOwnProperty.call(arguments_, p.name) ||
            p.name === "stream_sink" ||
            _CTX_ARG_NAMES.has(p.name),
        );
        if (!anyMatched && nonCtxParams.length === 1 && Object.keys(arguments_).length > 0) {
          result = fn({ ...arguments_ }, ctx);
        } else {
          const positionalArgs = nonCtxParams.map((p) => {
            if (p.name === "stream_sink") {
              return ctx.stream_sink;
            }
            if (_CTX_ARG_NAMES.has(p.name)) {
              return ctx;
            }
            return Object.prototype.hasOwnProperty.call(arguments_, p.name) ? arguments_[p.name] : undefined;
          });
          result = fn(...positionalArgs);
        }
      }
    } else {
      result = fn(arguments_);
    }
    if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as PromiseLike<unknown>).then === "function") {
      result = await (result as PromiseLike<unknown>);
    }
    return result;
  };
}

export interface ToolRouter {
  is_executor_routed?(function_name: string): boolean;
  dispatch_to_executor(
    tool_call: ToolCall,
    arguments_: ToolArguments,
    ctx: ToolContext,
  ): Promise<ToolOutcome>;
}

export interface RegisterPackageOptions {
  name: string;
  description: string;
  system_prompt?: string | null;
  requires?: string[] | null;
}

export interface RegisterToolOptions {
  requires?: string[] | null;
  hidden_when?: string[] | null;
  route?: string | null;
}

export class ToolRegistry {
  packages: Record<string, { name: string; description: string }> = {};
  package_prompts: Record<string, string> = {};
  tools: Record<string, Record<string, Record<string, unknown>>> = {};
  package_requires: Record<string, string[]> = {};

  register_package(path: string, options: RegisterPackageOptions): void {
    this.packages[path] = { name: options.name, description: options.description };
    if (options.system_prompt !== null && options.system_prompt !== undefined) {
      this.package_prompts[path] = options.system_prompt;
    }
    if (options.requires !== null && options.requires !== undefined) {
      this.package_requires[path] = [...options.requires];
    }
  }

  register_tool(
    domain_path: string,
    tool_name: string,
    tool_def: Record<string, unknown>,
    handler: AnyCallable | null = null,
    options?: RegisterToolOptions,
  ): void {
    if (!this.tools[domain_path]) {
      this.tools[domain_path] = {};
    }
    const tool_def_with_handler: Record<string, unknown> = { ...tool_def };
    if (handler) {
      tool_def_with_handler["_handler"] = handler;
    }
    if (options?.requires !== null && options?.requires !== undefined) {
      tool_def_with_handler["_requires"] = [...options.requires];
    }
    if (options?.hidden_when !== null && options?.hidden_when !== undefined) {
      tool_def_with_handler["_hidden_when"] = [...options.hidden_when];
    }
    if (options?.route !== null && options?.route !== undefined) {
      tool_def_with_handler["_route"] = String(options.route);
    }
    this.tools[domain_path]![tool_name] = tool_def_with_handler;
  }

  annotate_tool(domain_path: string, tool_name: string, options: RegisterToolOptions): void {
    const entry = this.tools[domain_path]?.[tool_name];
    if (!entry) {
      throw new Error(`annotate_tool: tool not registered: ${domain_path}/${tool_name}`);
    }
    if (options.requires !== null && options.requires !== undefined) {
      entry["_requires"] = [...options.requires];
    }
    if (options.hidden_when !== null && options.hidden_when !== undefined) {
      entry["_hidden_when"] = [...options.hidden_when];
    }
    if (options.route !== null && options.route !== undefined) {
      entry["_route"] = String(options.route);
    }
  }

  route_of(function_name: string): string | null {
    for (const defs of Object.values(this.tools)) {
      const entry = defs[function_name];
      if (entry !== undefined) {
        const route = entry["_route"];
        return route ? String(route) : null;
      }
    }
    return null;
  }

  is_executor_routed(function_name: string): boolean {
    return this.route_of(function_name) === ROUTE_EXECUTOR;
  }

  domain_of(function_name: string): string | null {
    for (const [path, defs] of Object.entries(this.tools)) {
      if (Object.prototype.hasOwnProperty.call(defs, function_name)) {
        return path;
      }
    }
    return null;
  }

  register_unified_handler(domain_path: string, tool_name: string, adapter: UnifiedToolHandler): void {
    const entry = this.tools[domain_path]?.[tool_name];
    if (!entry) {
      throw new Error(`register_unified_handler: tool not registered: ${domain_path}/${tool_name}`);
    }
    entry["_uhandler"] = adapter;
  }

  tools_for_domain(domain_path: string): Array<Record<string, unknown>> {
    const tools: Array<Record<string, unknown>> = [];
    const defs = this.tools[domain_path];
    if (defs) {
      for (const tool_def of Object.values(defs)) {
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(tool_def)) {
          if (!k.startsWith("_")) {
            clean[k] = v;
          }
        }
        tools.push(clean);
      }
    }
    return tools;
  }

  tool_handler(domain_path: string, tool_name: string): AnyCallable | null {
    const entry = this.tools[domain_path]?.[tool_name];
    return entry && typeof entry["_handler"] === "function" ? (entry["_handler"] as AnyCallable) : null;
  }

  unified_handler(domain_path: string, tool_name: string): UnifiedToolHandler | null {
    const entry = this.tools[domain_path]?.[tool_name];
    return entry && typeof entry["_uhandler"] === "function"
      ? (entry["_uhandler"] as UnifiedToolHandler)
      : null;
  }

  has_package(path: string): boolean {
    const defs = this.tools[path];
    return Boolean(defs && Object.keys(defs).length > 0);
  }

  available_domains(): Array<{ path: string; name: string; description: string }> {
    const group_paths = new Set<string>();
    for (const p of Object.keys(this.packages)) {
      const slashCount = (p.match(/\//g) ?? []).length;
      if (slashCount > 1) {
        const parent = p.slice(0, p.lastIndexOf("/"));
        if (Object.prototype.hasOwnProperty.call(this.packages, parent)) {
          group_paths.add(parent);
        }
      }
    }
    const domains: Array<{ path: string; name: string; description: string }> = [];
    for (const [path, info] of Object.entries(this.packages)) {
      if (path === "/tools") {
        continue;
      }
      if (this.has_package(path) || group_paths.has(path)) {
        domains.push({ path, name: info.name, description: info.description });
      }
    }
    return domains;
  }

  catalog_json(options?: { include_root?: boolean; include_parameters?: boolean }): Record<string, unknown> {
    const include_root = options?.include_root ?? true;
    const include_parameters = options?.include_parameters ?? false;
    const packages: Array<Record<string, unknown>> = [];
    for (const path of Object.keys(this.tools).sort()) {
      if (!include_root && path === "/tools") {
        continue;
      }
      const info = this.packages[path] ?? { name: path, description: "" };
      const tools: Array<Record<string, unknown>> = [];
      for (const [_tool_name, tool_def] of Object.entries(this.tools[path] ?? {})) {
        const fn = (tool_def["function"] && typeof tool_def["function"] === "object"
          ? tool_def["function"]
          : {}) as Record<string, unknown>;
        const tool_item: Record<string, unknown> = {
          name: fn["name"] || _tool_name,
          description: fn["description"] || "",
        };
        if (include_parameters) {
          tool_item["parameters"] = fn["parameters"] || {};
        }
        tools.push(tool_item);
      }
      if (tools.length === 0) {
        continue;
      }
      tools.sort((a, b) => String(a["name"] ?? "").localeCompare(String(b["name"] ?? "")));
      packages.push({
        path,
        name: info.name || path,
        description: info.description || "",
        tools,
      });
    }
    return { root: "/tools", packages };
  }

  visible_tools(domains: ReadonlyArray<string>, capabilities: ReadonlySet<string>): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const domain of domains) {
      const pkgReq = this.package_requires[domain] ?? [];
      if (pkgReq.some((tag) => !capabilities.has(tag))) {
        continue;
      }
      for (const [tool_name, tool_def] of Object.entries(this.tools[domain] ?? {})) {
        const fn = (tool_def["function"] && typeof tool_def["function"] === "object"
          ? tool_def["function"]
          : {}) as Record<string, unknown>;
        const name = String(fn["name"] || tool_name);
        if (seen.has(name)) {
          continue;
        }
        const reqs = Array.isArray(tool_def["_requires"]) ? (tool_def["_requires"] as string[]) : [];
        if (reqs.some((tag) => !capabilities.has(tag))) {
          continue;
        }
        const hidden = Array.isArray(tool_def["_hidden_when"]) ? (tool_def["_hidden_when"] as string[]) : [];
        if (hidden.some((tag) => capabilities.has(tag))) {
          continue;
        }
        seen.add(name);
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(tool_def)) {
          if (!k.startsWith("_")) {
            clean[k] = v;
          }
        }
        out.push(clean);
      }
    }
    return out;
  }

  opened_package_prompts(opened_packages: ReadonlyArray<string>): string {
    const parts: string[] = [];
    for (const path of opened_packages || []) {
      if (!path || path === "/tools") {
        continue;
      }
      const prompt = (this.package_prompts[path] ?? "").trim();
      if (prompt) {
        parts.push(prompt);
      }
    }
    return parts.join("\n\n");
  }
}

export const DEFAULT_REGISTRY = new ToolRegistry();
export const TOOL_REGISTRY = DEFAULT_REGISTRY.tools;
export const DOMAIN_INFO = DEFAULT_REGISTRY.packages;
export const PACKAGE_SYSTEM_PROMPTS = DEFAULT_REGISTRY.package_prompts;

export function register_package(path: string, options: RegisterPackageOptions): void {
  DEFAULT_REGISTRY.register_package(path, options);
}

export function register_tool(
  domain_path: string,
  tool_name: string,
  tool_def: Record<string, unknown>,
  handler: AnyCallable | null = null,
  options?: RegisterToolOptions,
): void {
  DEFAULT_REGISTRY.register_tool(domain_path, tool_name, tool_def, handler, options);
}

export function get_tools_for_domain(domain_path: string): Array<Record<string, unknown>> {
  return DEFAULT_REGISTRY.tools_for_domain(domain_path);
}

export function get_tool_handler(domain_path: string, tool_name: string): AnyCallable | null {
  return DEFAULT_REGISTRY.tool_handler(domain_path, tool_name);
}

export function register_unified_handler(
  domain_path: string,
  tool_name: string,
  adapter: UnifiedToolHandler,
): void {
  DEFAULT_REGISTRY.register_unified_handler(domain_path, tool_name, adapter);
}

export function get_unified_handler(domain_path: string, tool_name: string): UnifiedToolHandler | null {
  return DEFAULT_REGISTRY.unified_handler(domain_path, tool_name);
}

export function get_available_domains(): Array<{ path: string; name: string; description: string }> {
  return DEFAULT_REGISTRY.available_domains();
}

export function get_tool_catalog_json(options?: {
  include_root?: boolean;
  include_parameters?: boolean;
}): Record<string, unknown> {
  return DEFAULT_REGISTRY.catalog_json(options);
}

export function get_opened_package_prompts(opened_packages: ReadonlyArray<string>): string {
  return DEFAULT_REGISTRY.opened_package_prompts(opened_packages);
}
