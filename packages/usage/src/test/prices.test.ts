import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { createUsage } from "../index";
import { createModelsDevFeed } from "../pricing";
import { createAnthropic } from "../providers/anthropic";
import { tempHome, writeJsonl } from "./helpers/home";

it("reads history at once while models.dev hangs, unpriced, and prices it once the feed loads", async () => {
  let answer: ((response: Response) => void) | undefined;
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      })
  );
  const feed = createModelsDevFeed({
    fetch: fetchMock as unknown as typeof fetch,
  });
  const home = await tempHome();
  await writeJsonl(join(home, ".claude", "projects", "-repo", "s1.jsonl"), [
    {
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
      },
      requestId: "req_1",
      sessionId: "s1",
      timestamp: "2026-10-28T12:00:00Z",
      type: "assistant",
    },
  ]);
  const usage = createUsage({ catalog: feed.current });
  const account = createAnthropic({ env: {}, home })();
  usage.add(account);
  const since = new Date("2026-10-28T00:00:00Z");

  const before = await account.history(since, { catalog: feed.current });
  expect(before?.total.inputTokens).toBe(1_000_000);
  expect(before?.charge).toBeUndefined();

  answer?.(
    Response.json({
      models: { "anthropic/claude-sonnet-4-5": {} },
      providers: {
        anthropic: {
          models: { "claude-sonnet-4-5": { cost: { input: 3, output: 15 } } },
        },
      },
    })
  );
  await feed.loaded;

  const after = await account.history(since, { catalog: feed.current });
  expect(after?.charge).toEqual({
    amount: { amount: 3, unit: "usd" },
    basis: "notional",
  });
  feed.dispose();
});
