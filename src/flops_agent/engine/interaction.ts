/**
 * Interaction after tool execution — "stop here and wait for the user to decide".
 *
 * Mirror of Python `flops_agent/engine/interaction.py`.
 */

export enum InteractionKind {
  CONTINUE = "continue",
  WAIT = "wait",
  SUSPEND = "suspend",
}

/** Sentinel for when `result` is not overridden — `null`/`undefined` may be valid values. */
export const UNSET: unique symbol = Symbol("UNSET");

export type WaiterItem = readonly [event: unknown, result: unknown];

export interface InteractionOptions {
  kind?: InteractionKind;
  result?: unknown;
  marker?: Record<string, unknown>;
  waiter?: AsyncIterable<WaiterItem> | null;
}

export class Interaction {
  kind: InteractionKind;
  result: unknown;
  marker: Record<string, unknown>;
  waiter: AsyncIterable<WaiterItem> | null;

  constructor(kindOrOptions: InteractionKind | InteractionOptions = InteractionKind.CONTINUE, options?: Omit<InteractionOptions, "kind">) {
    if (typeof kindOrOptions === "object" && kindOrOptions !== null) {
      this.kind = kindOrOptions.kind ?? InteractionKind.CONTINUE;
      this.result = "result" in kindOrOptions ? kindOrOptions.result : UNSET;
      this.marker = kindOrOptions.marker ? { ...kindOrOptions.marker } : {};
      this.waiter = kindOrOptions.waiter ?? null;
    } else {
      this.kind = kindOrOptions;
      this.result = options && "result" in options ? options.result : UNSET;
      this.marker = options?.marker ? { ...options.marker } : {};
      this.waiter = options?.waiter ?? null;
    }
  }

  static proceed(result: unknown = UNSET): Interaction {
    return new Interaction(InteractionKind.CONTINUE, { result });
  }

  static wait_for(waiter: AsyncIterable<WaiterItem>): Interaction {
    return new Interaction(InteractionKind.WAIT, { waiter });
  }

  static suspend(marker?: Record<string, unknown> | null, extra?: Record<string, unknown>): Interaction {
    const m: Record<string, unknown> = { ...(marker ?? {}), ...(extra ?? {}) };
    return new Interaction(InteractionKind.SUSPEND, { marker: m });
  }
}

export class InteractionRequest {
  kind: string;
  payload: Record<string, unknown>;

  constructor(kind: string, payload?: Record<string, unknown>) {
    this.kind = kind;
    this.payload = payload ? { ...payload } : {};
  }
}

export interface StepPlanOptions {
  skip_llm?: boolean;
  tool_calls?: unknown[] | null;
  stop?: boolean;
  reason?: string;
}

export class StepPlan {
  skip_llm: boolean;
  tool_calls: unknown[];
  stop: boolean;
  reason: string;

  constructor(options: StepPlanOptions = {}) {
    this.skip_llm = options.skip_llm ?? false;
    this.tool_calls = options.tool_calls ? [...options.tool_calls] : [];
    this.stop = options.stop ?? false;
    this.reason = options.reason ?? "";
  }

  static call_llm(): StepPlan {
    return new StepPlan();
  }

  static dispatch(tool_calls: ReadonlyArray<unknown>): StepPlan {
    return new StepPlan({ skip_llm: true, tool_calls: [...tool_calls] });
  }

  static finish(reason: string = "stop"): StepPlan {
    return new StepPlan({ stop: true, reason });
  }

  toString(): string {
    if (this.stop) {
      return `<StepPlan finish ${JSON.stringify(this.reason)}>`;
    }
    if (this.skip_llm) {
      return `<StepPlan dispatch ${this.tool_calls.length} calls>`;
    }
    return "<StepPlan call_llm>";
  }
}

export enum ToolAction {
  PROCEED = "proceed",
  REWRITE = "rewrite",
  DENY = "deny",
  SUSPEND = "suspend",
}

export interface ToolGateOptions {
  action?: ToolAction;
  call?: unknown;
  result?: unknown;
  marker?: Record<string, unknown>;
}

export class ToolGate {
  action: ToolAction;
  call: unknown;
  result: unknown;
  marker: Record<string, unknown>;

  constructor(actionOrOptions: ToolAction | ToolGateOptions = ToolAction.PROCEED, options?: Omit<ToolGateOptions, "action">) {
    if (typeof actionOrOptions === "object" && actionOrOptions !== null) {
      this.action = actionOrOptions.action ?? ToolAction.PROCEED;
      this.call = actionOrOptions.call ?? null;
      this.result = actionOrOptions.result ?? null;
      this.marker = actionOrOptions.marker ? { ...actionOrOptions.marker } : {};
    } else {
      this.action = actionOrOptions;
      this.call = options?.call ?? null;
      this.result = options?.result ?? null;
      this.marker = options?.marker ? { ...options.marker } : {};
    }
  }

  static proceed(): ToolGate {
    return new ToolGate(ToolAction.PROCEED);
  }

  static rewrite(call: unknown): ToolGate {
    return new ToolGate(ToolAction.REWRITE, { call });
  }

  static deny(result: unknown): ToolGate {
    return new ToolGate(ToolAction.DENY, { result });
  }

  static suspend(marker: Record<string, unknown>): ToolGate {
    return new ToolGate(ToolAction.SUSPEND, { marker });
  }

  get proceeding(): boolean {
    return this.action === ToolAction.PROCEED || this.action === ToolAction.REWRITE;
  }

  get effective_call(): unknown {
    return this.action === ToolAction.REWRITE ? this.call : null;
  }
}

export enum TurnAction {
  AUTO = "auto",
  CONTINUE = "continue",
  STOP = "stop",
}

export class TurnDecision {
  action: TurnAction;
  reason: string;

  constructor(action: TurnAction = TurnAction.AUTO, reason: string = "") {
    this.action = action;
    this.reason = reason;
  }

  static auto(): TurnDecision {
    return new TurnDecision(TurnAction.AUTO);
  }

  static keep_going(): TurnDecision {
    return new TurnDecision(TurnAction.CONTINUE);
  }

  static stop(reason: string = "stop"): TurnDecision {
    return new TurnDecision(TurnAction.STOP, reason);
  }

  should_continue(had_tools: boolean): boolean {
    if (this.action === TurnAction.CONTINUE) {
      return true;
    }
    if (this.action === TurnAction.STOP) {
      return false;
    }
    return had_tools;
  }
}
