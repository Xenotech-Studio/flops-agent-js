/**
 * LLM streaming-completion seam for the framework.
 *
 * Mirror of Python `flops_agent/seams/llm_client.py`.
 */
import type { StreamChunk } from "../entities/contracts.js";

export interface LLMStreamClient {
  acompletion(request: Record<string, unknown>): Promise<AsyncIterable<StreamChunk>>;
}
