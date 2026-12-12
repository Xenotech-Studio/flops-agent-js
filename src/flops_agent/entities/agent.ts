/**
 * Assistant identity, model preference, and optional long-term memory.
 *
 * Mirror of Python `flops_agent/entities/agent.py`.
 */
import type { Query } from "./query.js";
import type { Session } from "./session.js";

export interface Memory {
  recall(session: Session | null, options?: { query?: Query | null }): Promise<string>;
  remember(session: Session): Promise<void>;
}

export interface AgentOptions {
  id?: string;
  name?: string;
  instructions?: string;
  model?: string | null;
  memory?: Memory | null;
  metadata?: Record<string, unknown>;
}

export class Agent {
  id: string;
  name: string;
  instructions: string;
  model: string | null;
  memory: Memory | null;
  metadata: Record<string, unknown>;

  constructor(options: AgentOptions = {}) {
    this.id = options.id ?? "";
    this.name = options.name ?? "";
    this.instructions = options.instructions ?? "";
    this.model = options.model ?? null;
    this.memory = options.memory ?? null;
    this.metadata = options.metadata ? { ...options.metadata } : {};
  }

  async persona(_session: Session | null, _options?: { query?: Query | null }): Promise<string> {
    return this.instructions;
  }

  async recall(session: Session | null, options?: { query?: Query | null }): Promise<string> {
    if (this.memory == null) {
      return "";
    }
    try {
      return (await this.memory.recall(session, options)) || "";
    } catch (err) {
      console.error(`agent ${this.id || this.name} recall failed`, err);
      return "";
    }
  }

  schedule_remember(session: Session): Promise<void> | null {
    const memory = this.memory;
    if (memory == null) {
      return null;
    }
    const run = async (): Promise<void> => {
      try {
        await memory.remember(session);
      } catch (err) {
        console.error(`agent ${this.id || this.name} remember failed`, err);
      }
    };
    return Promise.resolve().then(run);
  }

  toString(): string {
    const bits: string[] = [this.name || this.id || "unnamed"];
    if (this.model) {
      bits.push(this.model);
    }
    if (this.memory !== null) {
      bits.push("memory");
    }
    return `<Agent ${bits.join(" ")}>`;
  }
}
