import { claudeCodeProvider } from "@foundry/models/providers/claude-code";
import { codexProvider } from "@foundry/models/providers/codex";
import { cursorProvider } from "@foundry/models/providers/cursor";
import { piProvider } from "@foundry/models/providers/pi";
import { expect, it, vi } from "vitest";

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
  throw new Error("Claude Agent SDK unavailable");
});

vi.mock("@cursor/sdk", () => {
  throw new Error("Cursor SDK unavailable");
});

it("constructs and disposes unused providers without their optional SDKs", async () => {
  const providers = [
    claudeCodeProvider({ env: {} }),
    codexProvider({ env: {} }),
    cursorProvider({ env: {} }),
    piProvider(),
  ];
  expect(providers.map((provider) => provider.id)).toEqual([
    "claude-code",
    "codex",
    "cursor",
    "pi",
  ]);
  expect(providers.map((provider) => provider.languageModel)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  await Promise.all(providers.map((provider) => provider.dispose?.()));
});
