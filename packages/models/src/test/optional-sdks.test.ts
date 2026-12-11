import { claudeCodeProvider } from "@foundry/models/providers/claude-code";
import { codexProvider } from "@foundry/models/providers/codex";
import { piProvider } from "@foundry/models/providers/pi";
import { expect, it, vi } from "vitest";
import { openLanguageModel } from "./helpers/fake-provider";

vi.mock("ai-sdk-provider-claude-code", () => {
  throw new Error("Claude Code SDK unavailable");
});
vi.mock("ai-sdk-provider-codex-cli", () => {
  throw new Error("Codex SDK unavailable");
});
vi.mock("ai-sdk-provider-pi", () => {
  throw new Error("Pi SDK unavailable");
});

it("constructs and disposes unused providers without their optional SDKs", async () => {
  const providers = [
    claudeCodeProvider({ env: {} }),
    codexProvider({ env: {} }),
    piProvider(),
  ];
  expect(
    providers.map((provider) => openLanguageModel(provider, "example").modelId)
  ).toEqual(["example", "example", "example"]);
  await Promise.all(providers.map((provider) => provider.dispose?.()));
});
