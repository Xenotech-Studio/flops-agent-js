/**
 * A contribution added to one agent turn.
 *
 * Mirror of Python `flops_agent/entities/query.py`.
 */

export enum Contributor {
  USER = "user",
  ANSWER = "answer",
  SYSTEM_EVENT = "system_event",
}

export interface QueryOptions {
  content?: string | Array<Record<string, unknown>> | unknown | null;
  by?: Contributor;
  attachments?: Array<Record<string, unknown>>;
  refs?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
}

export class Query {
  content: string | Array<Record<string, unknown>> | unknown | null;
  by: Contributor;
  attachments: Array<Record<string, unknown>>;
  refs: Array<Record<string, unknown>>;
  metadata: Record<string, unknown>;

  constructor(options: QueryOptions = {}) {
    this.content = options.content ?? null;
    this.by = options.by ?? Contributor.USER;
    this.attachments = options.attachments ? [...options.attachments] : [];
    this.refs = options.refs ? [...options.refs] : [];
    this.metadata = options.metadata ? { ...options.metadata } : {};
  }

  get is_empty(): boolean {
    if (this.attachments.length > 0 || this.refs.length > 0) {
      return false;
    }
    if (typeof this.content === "string") {
      return this.content.trim().length === 0;
    }
    if (Array.isArray(this.content)) {
      return this.content.length === 0;
    }
    if (this.content && typeof this.content === "object") {
      return Object.keys(this.content as Record<string, unknown>).length === 0;
    }
    return !this.content;
  }

  get is_user_initiated(): boolean {
    return this.by !== Contributor.SYSTEM_EVENT;
  }

  static text(text: string, options: Omit<QueryOptions, "content"> = {}): Query {
    return new Query({ ...options, content: text });
  }

  static answer(content: unknown, options: Omit<QueryOptions, "content" | "by"> = {}): Query {
    return new Query({ ...options, content, by: Contributor.ANSWER });
  }

  static event(content: unknown, options: Omit<QueryOptions, "content" | "by"> = {}): Query {
    return new Query({ ...options, content, by: Contributor.SYSTEM_EVENT });
  }

  toString(): string {
    let preview: string;
    if (typeof this.content === "string") {
      preview = JSON.stringify(this.content.slice(0, 40).replace(/\n/g, " "));
    } else if (Array.isArray(this.content) && this.content.length > 0) {
      preview = `'<${this.content.length} blocks>'`;
    } else {
      preview = "''";
    }
    const extra =
      (this.attachments.length ? ` +${this.attachments.length}att` : "") +
      (this.refs.length ? ` +${this.refs.length}ref` : "");
    return `<Query by=${this.by} ${preview}${extra}>`;
  }
}
