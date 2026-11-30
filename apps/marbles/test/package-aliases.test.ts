import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { step as publishedStep } from "@foundry.sh/marbles";
import { Engine as PublishedLibEngine } from "@foundry.sh/marbles/lib";
import { defineProvider as publishedDefineProvider } from "@foundry.sh/marbles/providers";
import { claudeCode as publishedClaudeCode } from "@foundry.sh/marbles/providers/claude-code";
import { codex as publishedCodex } from "@foundry.sh/marbles/providers/codex";
import { gateway as publishedGateway } from "@foundry.sh/marbles/providers/gateway";
import { pi as publishedPi } from "@foundry.sh/marbles/providers/pi";
import { vercel as publishedVercel } from "@foundry.sh/marbles/providers/vercel";
import { describe, expect, it } from "vitest";

import { step } from "~/authoring/index";
import { defineProvider } from "~/authoring/providers";
import { Engine as PortableEngine } from "~/lib/index";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { gateway } from "~/providers/gateway";
import { pi } from "~/providers/pi";
import { vercel } from "~/providers/vercel";

const subpaths: [string, unknown, unknown][] = [
  [".", publishedStep, step],
  ["./lib", PublishedLibEngine, PortableEngine],
  ["./providers", publishedDefineProvider, defineProvider],
  ["./providers/claude-code", publishedClaudeCode, claudeCode],
  ["./providers/codex", publishedCodex, codex],
  ["./providers/gateway", publishedGateway, gateway],
  ["./providers/pi", publishedPi, pi],
  ["./providers/vercel", publishedVercel, vercel],
];

const manifest = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8")
) as { exports: Record<string, unknown> };

describe("package source aliases", () => {
  it("covers every published subpath", () => {
    expect(subpaths.map(([subpath]) => subpath).sort()).toEqual(
      Object.keys(manifest.exports).sort()
    );
  });

  it.each(subpaths)(
    "resolves %s to the entry it is built from",
    (_subpath, published, source) => {
      expect(published).toBe(source);
    }
  );
});
