/**
 * Tool registry and dispatch protocol for service-oriented agents.
 */
export { dispatch_tool } from "./dispatch.js";
export { register_on_executor_package } from "./on_executor.js";
export {
  ROUTE_EXECUTOR,
  ToolContext,
  ToolRegistry,
  kwargs_adapter,
  TOOL_REGISTRY,
  DEFAULT_REGISTRY,
  DOMAIN_INFO,
  PACKAGE_SYSTEM_PROMPTS,
  register_package,
  register_tool,
  get_tools_for_domain,
  get_tool_handler,
  register_unified_handler,
  get_unified_handler,
  get_available_domains,
  get_tool_catalog_json,
  get_opened_package_prompts,
} from "./registry.js";
export type {
  ToolRouter,
  ToolContextOptions,
  UnifiedToolHandler,
  RegisterPackageOptions,
  RegisterToolOptions,
} from "./registry.js";
export {
  tool_call_to_openai,
  tool_call_from_dict,
  parse_tool_arguments,
  normalize_tools,
  schema_from_callable,
  result_to_content,
  json_brackets_balanced,
  repair_unquoted_json_values,
  ParsedArguments,
  FAIL_NOT_OBJECT,
  FAIL_INVALID_JSON,
  FAIL_TRUNCATED,
} from "./schema.js";
export { register_ask_user_question, normalize_questions, ASK_USER_QUESTION_DEF } from "./ask_user.js";
export { register_package_navigation } from "./navigation.js";
