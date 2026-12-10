import { createUsage, UsageAccountNotFoundError } from "@foundry/usage";
import { defineProvider, window } from "@foundry/usage/provider";
import { afterEach, describe, expect, it } from "vitest";
import { UsageError, type UsageErrorCode } from "~/authoring";
import { dispose, setHost } from "~/authoring/runtime";
import { usage } from "~/authoring/usage";
import { isActionableError } from "~/cli/errors";
import type { Engine } from "~/lib/engine";
import { testEngine } from "./helpers/engine";

const engines: Engine[] = [];

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await dispose();
});

const MARBLES_HINT =
  'Usage accounts come from enabled providers; run "marbles providers setup --yes" (or "marbles providers") to configure them.';
const UNHOSTED_HINT =
  "No Marbles host is active; register standalone usage accounts with usage.add(...) or run inside a Marbles workspace.";

describe("usage missing-account errors in Marbles", () => {
  it("wraps missing-account errors on query, budget, and share with a Marbles hint, preserves cause, and marks them actionable", async () => {
    for (const [stage, act] of [
      ["query (unhosted)", () => usage.query("standalone-missing")],
      ["budget (unhosted)", () => usage.budget("standalone-missing")],
      ["share (unhosted)", () => usage.share("standalone-missing")],
    ] as const) {
      const error = await act().catch((thrown: unknown) => thrown);
      expect(error, stage).toBeInstanceOf(UsageAccountNotFoundError);
      expect(error, stage).toMatchObject({
        account: "standalone-missing",
        code: "account_not_found",
        message: expect.stringContaining(UNHOSTED_HINT),
      });
      expect(
        (error as UsageAccountNotFoundError).message,
        `${stage} does not recommend providers setup`
      ).not.toContain("marbles providers setup");
      expect(
        (error as UsageAccountNotFoundError).cause,
        `${stage} cause`
      ).toBeInstanceOf(UsageAccountNotFoundError);
    }

    const emptyEngine = testEngine({
      print: () => undefined,
      providerUsage: createUsage(),
      workspaceId: "ws-empty-usage",
    });
    engines.push(emptyEngine);
    setHost(emptyEngine);

    for (const [stage, act] of [
      ["query (empty)", () => usage.query("anthropic")],
      ["budget (empty)", () => usage.budget("anthropic")],
      ["share (empty)", () => usage.share("anthropic")],
    ] as const) {
      const error = await act().catch((thrown: unknown) => thrown);
      expect(error, stage).toBeInstanceOf(UsageError);
      expect(error, stage).toBeInstanceOf(UsageAccountNotFoundError);
      const code: UsageErrorCode | undefined =
        error instanceof UsageError ? error.code : undefined;
      expect(code, `${stage} code`).toBe("account_not_found");
      expect(isActionableError(error), `${stage} actionable`).toBe(true);
      expect(error, stage).toMatchObject({
        account: "anthropic",
        code: "account_not_found",
        message: `No usage account named "anthropic" is added (no usage accounts are currently registered). ${MARBLES_HINT}`,
        registeredAccounts: [],
      });
      const { cause } = error as UsageAccountNotFoundError;
      expect(cause, `${stage} cause`).toBeInstanceOf(UsageAccountNotFoundError);
      expect(
        (cause as UsageAccountNotFoundError).message,
        `${stage} cause message`
      ).toBe(
        'No usage account named "anthropic" is added (no usage accounts are currently registered).'
      );
    }

    await emptyEngine.dispose();
    engines.length = 0;

    const provider = defineProvider({
      credential: () => ({}),
      id: "anthropic",
      limits: async () => ({ limits: [window.weekly({ usedPercent: 10 })] }),
    });
    const populatedUsage = createUsage();
    populatedUsage.add(provider({ name: "claude-code" }));
    populatedUsage.add(provider({ name: "codex" }));
    const populatedEngine = testEngine({
      print: () => undefined,
      providerUsage: populatedUsage,
      workspaceId: "ws-populated-usage",
    });
    engines.push(populatedEngine);
    setHost(populatedEngine);

    for (const [stage, act] of [
      ["query (populated)", () => usage.query("anthropic")],
      ["budget (populated)", () => usage.budget("anthropic")],
      ["share (populated)", () => usage.share("anthropic")],
    ] as const) {
      const error = await act().catch((thrown: unknown) => thrown);
      expect(error, stage).toBeInstanceOf(UsageError);
      expect(error, stage).toBeInstanceOf(UsageAccountNotFoundError);
      const code: UsageErrorCode | undefined =
        error instanceof UsageError ? error.code : undefined;
      expect(code, `${stage} code`).toBe("account_not_found");
      expect(isActionableError(error), `${stage} actionable`).toBe(true);
      expect(error, stage).toMatchObject({
        account: "anthropic",
        code: "account_not_found",
        message: `No usage account named "anthropic" is added. Registered accounts: claude-code, codex. ${MARBLES_HINT}`,
        registeredAccounts: ["claude-code", "codex"],
      });
      const { cause } = error as UsageAccountNotFoundError;
      expect(cause, `${stage} cause`).toBeInstanceOf(UsageAccountNotFoundError);
      expect(
        (cause as UsageAccountNotFoundError).message,
        `${stage} cause message`
      ).toBe(
        'No usage account named "anthropic" is added. Registered accounts: claude-code, codex.'
      );
    }

    expect(
      isActionableError(new UsageAccountNotFoundError("anthropic")),
      "direct @foundry/usage error is actionable"
    ).toBe(true);
  });
});
