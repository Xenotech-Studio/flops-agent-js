/**
 * Generic package-navigation registration mechanism.
 *
 * Mirror of Python `flops_agent/tools/navigation.py`.
 */
import { DEFAULT_REGISTRY, type ToolContext, type ToolRegistry } from "./registry.js";

interface NavRuntimeLike {
  load_session(session_id: string, options?: { owner_id?: string }): Promise<unknown>;
  open_packages_async(session: unknown, package_paths: unknown): Promise<Record<string, unknown>>;
  close_packages_async(session: unknown, package_paths: unknown): Promise<Record<string, unknown>>;
}

async function _session_and_runtime(
  ctx: ToolContext,
): Promise<{ pair: [unknown, NavRuntimeLike] | null; err: Record<string, unknown> | null }> {
  const runtime = ctx.runtime as NavRuntimeLike | null;
  if (runtime == null) {
    return {
      pair: null,
      err: { success: false, error: "package navigation requires Runtime (ctx.runtime is empty)" },
    };
  }
  let session = ctx.session;
  if (session == null) {
    session = await runtime.load_session(ctx.session_id, { owner_id: ctx.user_id });
  }
  return { pair: [session, runtime], err: null };
}

async function _open(arguments_: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const { pair, err } = await _session_and_runtime(ctx);
  if (err !== null || pair === null) {
    return err;
  }
  const [session, runtime] = pair;
  return await runtime.open_packages_async(session, arguments_["package_paths"]);
}

async function _close(arguments_: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const { pair, err } = await _session_and_runtime(ctx);
  if (err !== null || pair === null) {
    return err;
  }
  const [session, runtime] = pair;
  return await runtime.close_packages_async(session, arguments_["package_paths"]);
}

function _definition_name(definition: Record<string, unknown>): string {
  const fn = definition["function"];
  const name =
    fn !== null && typeof fn === "object" && !Array.isArray(fn)
      ? (fn as Record<string, unknown>)["name"]
      : null;
  if (typeof name !== "string" || !name.trim()) {
    throw new RangeError("package navigation definition requires a function name");
  }
  return name;
}

export interface RegisterPackageNavigationOptions {
  open_definition: Record<string, unknown>;
  close_definition: Record<string, unknown>;
}

export function register_package_navigation(
  registry: ToolRegistry | null = null,
  options?: RegisterPackageNavigationOptions,
): void {
  if (!options) {
    throw new RangeError("register_package_navigation requires open_definition and close_definition");
  }
  const reg = registry ?? DEFAULT_REGISTRY;
  const open_name = _definition_name(options.open_definition);
  const close_name = _definition_name(options.close_definition);
  reg.register_tool("/tools", open_name, options.open_definition);
  reg.register_unified_handler("/tools", open_name, _open);
  reg.register_tool("/tools", close_name, options.close_definition);
  reg.register_unified_handler("/tools", close_name, _close);
}
