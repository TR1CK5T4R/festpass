import Anthropic from '@anthropic-ai/sdk';

// The one seam between the copilot and a model provider. The agent loop only knows this interface, so
// tests drive it with a scripted fake, and another provider would be one more adapter.

export interface LlmRequest {
  system: string;
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  /** Aborts the call when the question's overall time limit runs out. */
  signal: AbortSignal;
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<Anthropic.Message>;
}

/**
 * Claude through the official SDK. The key comes from the API's env and stays on the server. Claude
 * Haiku 5.5 thinks adaptively by default, so replies are read by block type, never by position, and
 * every block (thinking included) goes back unchanged in the next request.
 */
export function anthropicLlm({ apiKey, model }: { apiKey: string; model: string }): LlmClient {
  const client = new Anthropic({ apiKey, maxRetries: 2 });
  return {
    complete: ({ system, messages, tools, signal }) =>
      client.messages.create(
        {
          model,
          max_tokens: 16_000,
          system,
          tools,
          messages,
          // Answering from a few small tool results needs little reasoning; keep it fast and cheap.
          output_config: { effort: 'low' },
        },
        { signal },
      ),
  };
}
