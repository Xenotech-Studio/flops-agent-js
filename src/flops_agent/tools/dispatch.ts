/**
 * Framework tool dispatch protocol: package gate -> route(server-side | executor) -> invoke.
 *
 * Mirror of Python `flops_agent/tools/dispatch.py`.
 */
import type { ToolArguments, ToolCall } from "../entities/contracts.js";
import {
  DEFAULT_REGISTRY,
  type ToolContext,
  type ToolRouter,
  kwargs_adapter,
} from "./registry.js";

export async function dispatch_tool(
  tool_call: ToolCall,
  arguments_: ToolArguments,
  ctx: ToolContext,
  options?: { router?: ToolRouter | null },
): Promise<unknown> {
  const router = options?.router ?? null;
  const function_name = ctx.function_name;
  const tool_domains = ctx.tool_domains;
  const reg = ctx.registry ?? DEFAULT_REGISTRY;

  let routed = reg.is_executor_routed(function_name);
  if (!routed && router !== null && typeof router.is_executor_routed === "function") {
    routed = Boolean(router.is_executor_routed(function_name));
  }
  if (routed) {
    if (router === null) {
      return {
        success: false,
        error: `Tool ${function_name} is registered to run on the executor, but this process has no executor dispatch configured (ToolRouter).`,
      };
    }
    return await router.dispatch_to_executor(tool_call, arguments_, ctx);
  }

  let handler = null;
  let domain_hint: string | null = null;
  const domain_candidates = Array.isArray(tool_domains)
    ? tool_domains.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
    : [];

  for (const d of domain_candidates) {
    const h = reg.tool_handler(d, function_name);
    const uh = reg.unified_handler(d, function_name);
    if (h !== null || uh !== null) {
      handler = h;
      domain_hint = d;
      break;
    }
  }

  if (domain_hint === null) {
    let required_domain: string | null = null;
    for (const [d, defs] of Object.entries(reg.tools)) {
      if (typeof d !== "string" || !d.trim()) {
        continue;
      }
      const entry = defs[function_name];
      if (entry && (entry["_handler"] != null || entry["_uhandler"] != null)) {
        required_domain = d;
        break;
      }
    }
    if (required_domain && required_domain !== "/tools") {
      const pkg_info = reg.packages[required_domain];
      const pkg_name = pkg_info?.name || required_domain;
      return {
        success: false,
        error: `Tool ${function_name} requires its package to be opened before use.`,
        required_package_path: required_domain,
        required_package_name: pkg_name,
        open_package_request: { package_paths: [required_domain] },
      };
    }
    return {
      success: false,
      error: `Unknown tool: ${function_name} (tool_domains=${JSON.stringify(tool_domains)})`,
    };
  }

  try {
    let uhandler = reg.unified_handler(domain_hint, function_name);
    if (uhandler === null) {
      if (handler === null) {
        return { success: false, error: `Tool handler missing: ${function_name}` };
      }
      uhandler = kwargs_adapter(handler);
    }
    return await uhandler(arguments_, ctx);
  } catch (err) {
    return {
      success: false,
      error: `Tool execution error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
