import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AnthropicMachine } from "@foundry/usage/providers/anthropic";

import LIVE from "../fixtures/claude-usage.json";

type ClaudeQuery = NonNullable<AnthropicMachine["query"]>;

export const HANG = Symbol("hang");

export interface ClaudeScript {
  readonly init?: unknown;
  readonly usage?: unknown;
}

interface ClaudeSession {
  closed: boolean;
  readonly options: Options;
  readonly prompt: AsyncIterable<SDKUserMessage>;
}

const answer = (value: unknown): Promise<unknown> => {
  if (value === HANG) {
    return new Promise(() => undefined);
  }
  return value instanceof Error
    ? Promise.reject(value)
    : Promise.resolve(value);
};

export const liveUsage = (patch: Record<string, unknown> = {}) => ({
  ...LIVE.usage,
  rate_limits: { ...LIVE.usage.rate_limits, ...patch },
});

export const fakeClaude = (
  script: (options: Options) => ClaudeScript = () => ({})
) => {
  const sessions: ClaudeSession[] = [];
  const query: ClaudeQuery = ({ options, prompt }) => {
    const session: ClaudeSession = { closed: false, options, prompt };
    sessions.push(session);
    const { init, usage } = script(options);
    return {
      close: () => {
        session.closed = true;
      },
      initializationResult: () => answer(init ?? { account: LIVE.account }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
        answer(usage ?? LIVE.usage),
    } as unknown as ReturnType<ClaudeQuery>;
  };
  return { query, sessions };
};
