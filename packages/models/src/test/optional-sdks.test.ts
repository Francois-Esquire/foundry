import { claudeCodeProvider } from "@foundry/models/providers/claude-code";
import { codexProvider } from "@foundry/models/providers/codex";
import { piProvider } from "@foundry/models/providers/pi";
import { expect, it, vi } from "vitest";

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
  throw new Error("Claude Agent SDK unavailable");
});

it("constructs and disposes unused providers without their optional SDKs", async () => {
  const providers = [
    claudeCodeProvider({ env: {} }),
    codexProvider({ env: {} }),
    piProvider(),
  ];
  expect(providers.map((provider) => provider.id)).toEqual([
    "claude-code",
    "codex",
    "pi",
  ]);
  expect(providers.map((provider) => provider.languageModel)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  await Promise.all(providers.map((provider) => provider.dispose?.()));
});
