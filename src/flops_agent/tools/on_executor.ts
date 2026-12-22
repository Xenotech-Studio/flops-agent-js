/**
 * The framework's built-in executor tool package `/tools/on_executor`.
 *
 * Mirror of Python `flops_agent/tools/on_executor.py`.
 */
import { DEFAULT_REGISTRY, ROUTE_EXECUTOR, type ToolRegistry } from "./registry.js";

export const PACKAGE_PATH = "/tools/on_executor";
export const BASIC_PATH = "/tools/on_executor/basic";

export const DEFAULT_GROUP_NAME = "Executor Local Capabilities";
export const DEFAULT_GROUP_DESCRIPTION =
  "The overall entry point for local capabilities on the user's connected device. Opening this " +
  "package exposes the various executor sub-packages (basic: read/write local files, list " +
  "directories, run commands). Requires an online executor.";
export const DEFAULT_GROUP_PROMPT = `## Executor Local Capabilities (opened)

These are the capabilities of the user's **local device itself**. Sub-package tools are not
available just because this package is open -- request that the corresponding sub-package be
opened first, then call its tools. \`/tools/on_executor/basic\`:
read/write local files, list directories, full-text search, run one-off commands (including a
background long-running mode), and background task management.`;

export const DEFAULT_BASIC_NAME = "Executor Basic Tools Package";
export const DEFAULT_BASIC_DESCRIPTION =
  "On a connected executor: read / write / exact-replace files, list directories, full-text " +
  "search, run commands (including background mode: for processes that don't naturally " +
  "terminate such as dev servers or watchers, use the background parameter; a " +
  "[Background Task Completed] message is sent back when the process ends), and list / stop / " +
  "wait for background tasks. Requires an online executor and this package to be opened.";
export const DEFAULT_BASIC_PROMPT = `## Executor Basic Tools Package (opened)

- Path parameters are relative to the workspace root or absolute; file tools accept either path
  or file_path (either one).
- local_read_file supports offset/limit paging for continued reads; local_edit_file does exact
  replacement -- old_string must be unique within the file, otherwise it errors and reports the
  number of matches, at which point add more surrounding context or pass replace_all=true.
- For commands that don't naturally terminate (dev server, watcher, tail -f), use
  \`local_exec_command(background=true)\`, which immediately returns {task_id, pid, log_path};
  read log_path with local_read_file to check output midway, use local_task_stop to stop it, and
  local_task_wait to wait explicitly. Don't use background mode for short one-off commands.
- local_exec_command's stdin is closed and it doesn't retain state across commands; every call is
  a fresh process.
- When multiple devices are online, pass device_id in the call to target a specific device.`;

export const BASIC_TOOLS: Array<Record<string, unknown>> = [
  {
    type: "function",
    function: {
      name: "local_exec_command",
      description:
        "Execute a shell command on the local executor. Suitable for git clone, installing dependencies, running build/test commands. Returns exit_code/stdout/stderr.",
      parameters: {
        type: "object",
        properties: {
          description: { type: "string", description: "Short purpose description for UI display." },
          command: { type: "string", description: "The command string." },
          cwd: { type: "string", description: "Optional working directory." },
          timeout_seconds: { type: "integer", description: "Optional max run time in seconds (capped at 86400)." },
          background: { type: "boolean", description: "Optional background mode." },
          use_wsl: { type: "boolean", description: "Optional WSL2 bash execution on Windows executors." },
          device_id: { type: "string", description: "Optional target executor device_id." },
          conda_env: { type: "string", description: "Optional conda environment name." },
          conda_prefix: { type: "string", description: "Optional absolute path to conda prefix." },
          venv: { type: "string", description: "Optional path to Python venv directory." },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_list_files",
      description: "List the contents of a local workspace directory, suitable for inspecting project structure.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string", description: "Optional target executor device_id." },
          path: { type: "string", description: "Directory path (relative to workspace root or absolute)." },
          max_depth: { type: "integer", description: "Optional recursion depth, defaults to 2." },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_search_files",
      description: "Full-text search within a local executor's directory tree.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string", description: "Optional target executor device_id." },
          query: { type: "string", description: "Search content." },
          path: { type: "string", description: "Optional start directory." },
          is_regex: { type: "boolean", description: "Optional regex mode." },
          case_sensitive: { type: "boolean", description: "Optional case sensitivity." },
          max_results: { type: "integer", description: "Optional max matching lines (default/cap 200)." },
          include_patterns: { type: "array", items: { type: "string" } },
          exclude_patterns: { type: "array", items: { type: "string" } },
          exclude_dirs: { type: "array", items: { type: "string" } },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_read_file",
      description: "Read local file contents, including text files and images.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string" },
          path: { type: "string" },
          file_path: { type: "string" },
          max_bytes: { type: "integer" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_write_file",
      description: "Create or overwrite an entire file in the local workspace.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string" },
          path: { type: "string" },
          file_path: { type: "string" },
          content: { type: "string" },
        },
        required: ["content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_edit_file",
      description: "Make an exact replacement in a local file.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string" },
          path: { type: "string" },
          file_path: { type: "string" },
          old_string: { type: "string" },
          oldText: { type: "string" },
          new_string: { type: "string" },
          newText: { type: "string" },
          replace_all: { type: "boolean" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_task_list",
      description: "List all background tasks currently held in the local executor's memory.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string" },
          running_only: { type: "boolean" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_task_stop",
      description: "Stop a background task on the local executor.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string" },
          task_id: { type: "string" },
          grace_seconds: { type: "number" },
        },
        required: ["task_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "local_task_wait",
      description: "Explicitly block and wait for the specified background task to finish.",
      parameters: {
        type: "object",
        properties: {
          device_id: { type: "string" },
          task_id: { type: "string" },
          timeout_seconds: { type: "number" },
        },
        required: ["task_id"],
      },
    },
  },
];

export const BASIC_TOOL_REQUIRES: Record<string, string[]> = {
  local_exec_command: ["executor.command.exec"],
  local_list_files: ["executor.files.list"],
  local_search_files: ["executor.files.search"],
  local_read_file: ["executor.files.read"],
  local_write_file: ["executor.files.write"],
  local_edit_file: ["executor.files.write"],
  local_task_list: ["executor.task.list"],
  local_task_stop: ["executor.task.stop"],
  local_task_wait: ["executor.task.wait"],
};

export interface PackageCopy {
  name?: string;
  description?: string;
  system_prompt?: string | null;
}

export interface RegisterOnExecutorOptions {
  group?: PackageCopy | null;
  basic?: PackageCopy | null;
  package_requires?: Iterable<string>;
  tool_definitions?: Readonly<Record<string, Readonly<Record<string, unknown>>>> | null;
}

function _validated_tool_override(
  expected_name: string,
  raw_def: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const copied = structuredClone(raw_def) as Record<string, unknown>;
  const fn_raw = copied["function"];
  if (!fn_raw || typeof fn_raw !== "object" || Array.isArray(fn_raw)) {
    throw new Error(`tool definition for '${expected_name}' requires a 'function' mapping`);
  }
  const actual_name = String((fn_raw as Record<string, unknown>)["name"] ?? "").trim();
  if (actual_name !== expected_name) {
    throw new Error(
      `tool definition key '${expected_name}' does not match function.name '${actual_name}'`,
    );
  }
  return copied;
}

function _ensure_package(
  reg: ToolRegistry,
  path: string,
  copy: PackageCopy | null | undefined,
  default_name: string,
  default_description: string,
  default_prompt: string,
): void {
  if (copy != null) {
    reg.register_package(path, {
      name: String(copy.name || default_name),
      description: String(copy.description || default_description),
      system_prompt: copy.system_prompt ?? null,
    });
    return;
  }
  if (Object.prototype.hasOwnProperty.call(reg.packages, path)) {
    return;
  }
  reg.register_package(path, {
    name: default_name,
    description: default_description,
    system_prompt: default_prompt,
  });
}

export function register_on_executor_package(
  registry: ToolRegistry | null = null,
  options?: RegisterOnExecutorOptions,
): string[] {
  const known_names = new Set(
    BASIC_TOOLS.map((t) => String((t["function"] as Record<string, unknown>)["name"])),
  );
  const overrides = new Map<string, Record<string, unknown>>();
  if (options?.tool_definitions != null) {
    for (const [override_name, override_def] of Object.entries(options.tool_definitions)) {
      if (!known_names.has(override_name)) {
        const expected = Array.from(known_names).sort().join(", ");
        throw new Error(
          `Unknown on_executor basic tool override '${override_name}'; expected one of [${expected}]`,
        );
      }
      overrides.set(override_name, _validated_tool_override(override_name, override_def));
    }
  }
  const reg = registry ?? DEFAULT_REGISTRY;
  _ensure_package(reg, PACKAGE_PATH, options?.group, DEFAULT_GROUP_NAME, DEFAULT_GROUP_DESCRIPTION, DEFAULT_GROUP_PROMPT);
  _ensure_package(reg, BASIC_PATH, options?.basic, DEFAULT_BASIC_NAME, DEFAULT_BASIC_DESCRIPTION, DEFAULT_BASIC_PROMPT);
  const requires = Array.from(options?.package_requires ?? ["executor:online"]).map((t) => String(t));
  if (requires.length > 0) {
    reg.package_requires[PACKAGE_PATH] = [...requires];
    reg.package_requires[BASIC_PATH] = [...requires];
  }
  const names: string[] = [];
  for (const tool_def of BASIC_TOOLS) {
    const fn = tool_def["function"] as Record<string, unknown>;
    const name = String(fn["name"]);
    const effective_def = overrides.get(name) ?? (structuredClone(tool_def) as Record<string, unknown>);
    reg.register_tool(BASIC_PATH, name, effective_def, null, {
      requires: [...(BASIC_TOOL_REQUIRES[name] ?? [])],
      route: ROUTE_EXECUTOR,
    });
    names.push(name);
  }
  return names;
}
