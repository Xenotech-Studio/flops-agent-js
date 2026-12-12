/**
 * Framework tool-executor seam.
 *
 * Mirror of Python `flops_agent/seams/executor.py`.
 */
import { type ToolCall, ToolOutcome } from "../entities/contracts.js";
import { dispatch_tool } from "../tools/dispatch.js";
import { ToolContext, type ToolRouter } from "../tools/registry.js";
import { parse_tool_arguments } from "../tools/schema.js";

function _has_error(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, "error")
  );
}

export interface ToolExecutor {
  execute(call: ToolCall, ctx: ToolContext): Promise<ToolOutcome>;
}

export class DefaultToolExecutor implements ToolExecutor {
  private readonly _router: ToolRouter | null;

  constructor(options?: { router?: ToolRouter | null }) {
    this._router = options?.router ?? null;
  }

  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolOutcome> {
    const parsed = parse_tool_arguments(call.function.arguments);
    if (!parsed.ok) {
      return new ToolOutcome(
        {
          success: false,
          error: `Tool arguments are not valid JSON (${parsed.fail_kind}): ${parsed.error}`,
          tool_name: ctx.function_name,
          arguments_fail_kind: parsed.fail_kind,
        },
        false,
      );
    }
    const result = await dispatch_tool(call, parsed.arguments, ctx, { router: this._router });
    if (result instanceof ToolOutcome) {
      return result;
    }
    return new ToolOutcome(result, !_has_error(result));
  }
}

export { ToolContext };
