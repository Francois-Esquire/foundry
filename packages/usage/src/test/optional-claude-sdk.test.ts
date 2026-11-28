import { expect, it, vi } from "vitest";

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
  throw new Error("Claude Agent SDK unavailable");
});

it("loads root usage and provider modules without eagerly importing the Claude Agent SDK", async () => {
  const { createUsage } = await import("../index");
  const { anthropic, anthropicBilling } = await import(
    "../providers/anthropic"
  );

  const usage = createUsage();
  const billing = anthropicBilling({
    adminKey: "sk-admin",
    cap: 100,
    name: "org",
  });
  usage.add(billing);
  expect(anthropic.id).toBe("anthropic");
  expect(usage.has("org")).toBe(true);
});
