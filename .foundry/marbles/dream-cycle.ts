import {
  agent,
  artifact,
  durable,
  feed,
  models,
  prompt,
  run,
  schedule,
  skills,
  step,
  workflow,
} from "@foundry.sh/marbles";
import { z } from "zod";

const HARNESSES = ["antigravity", "claude-code", "codex"] as const;
type Harness = (typeof HARNESSES)[number];

const dreamCycleSkill = skills.define({
  manifest: `---
name: dream-cycle
description: Inspect harness memory and repository context files to surface drift, contradictions, and stale instructions.
---
Inspect the supplied inventory of tracked instruction files (AGENTS.md,
CLAUDE.md), domain context docs (CONTEXT.md, docs/CONTEXT-MAP.md, ADRs), and
your harness's own local memory/context view. Note what your harness loads,
flag contradictions or stale guidance, and list concrete updates with exact
file paths. Do not edit files.`,
});

export const dreamCycler = agent({
  name: "dream-cycler",
  prompt: prompt`Use ${dreamCycleSkill} against @AGENTS.md and @docs/CONTEXT-MAP.md to audit harness memory and local context.`,
  skills: [dreamCycleSkill],
});

export const dreamContextInventory = step("dream-cycle-inventory")
  .describe(
    "Collect tracked AGENTS.md, CLAUDE.md, CONTEXT.md, ADR, and harness config files with git blob hashes."
  )
  .do(async () => {
    const listed = await run.exec(
      [
        "git",
        "ls-files",
        "-s",
        "--",
        "AGENTS.md",
        "CLAUDE.md",
        "**/AGENTS.md",
        "**/CLAUDE.md",
        "**/CONTEXT.md",
        "docs/CONTEXT-MAP.md",
        "docs/adr/*.md",
        ".claude/**",
        ".agents/plugins/**",
      ],
      { throwOnError: false }
    );
    if (listed.exitCode !== 0) {
      throw new Error(
        `Failed to inventory context files: ${listed.stderr.trim()}`
      );
    }
    const entries = listed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const files = entries
      .map((line) => line.split("\t")[1])
      .filter((path): path is string => Boolean(path));
    return { entries, files };
  });

const harnessAuditInput = z.object({
  entries: z.array(z.string()),
  files: z.array(z.string()),
  harness: z.enum(HARNESSES),
});

export interface HarnessDreamReport {
  readonly harness: Harness;
  readonly model: string | null;
  readonly notes: string | null;
  readonly skipped: boolean;
}

export const dreamHarnessAudit = step("dream-harness-audit")
  .describe(
    "Prompt one specific harness (antigravity, claude-code, or codex) to audit its memory and local context against tracked repo docs."
  )
  .config({ pool: "agents", profile: "read-only" })
  .input(harnessAuditInput)
  .do(async ({ entries, files, harness }): Promise<HarnessDreamReport> => {
    if (files.length === 0 || !models.available({ provider: harness })) {
      feed.log(
        `Dream Cycle: skipping ${harness} (unavailable or empty inventory)`
      );
      return { harness, model: null, notes: null, skipped: true };
    }

    return await durable(`dream-harness-audit:${harness}`, async (): Promise<HarnessDreamReport> => {
      const session = await dreamCycler.extend({ provider: harness }).session();
      feed.log(
        `Dream Cycle: auditing ${files.length} context files on ${harness}`
      );
      const reply = await session.generate(
        prompt`Run ${dreamCycleSkill} as the ${harness} harness over @AGENTS.md, @docs/CONTEXT-MAP.md, and these ${String(files.length)} tracked files:\n${JSON.stringify(files, null, 2)}`,
        { signal: AbortSignal.timeout(240_000) }
      );
      if (reply.status !== "complete" || reply.text.trim() === "") {
        throw new Error(
          `Dream Cycle (${harness}) returned ${reply.status} without notes.`
        );
      }
      return {
        harness,
        model: session.ref.model ?? null,
        notes: reply.text,
        skipped: false,
      };
    }, [harness, entries]);
  });

export const dreamCycle = workflow("dream-cycle")
  .describe(
    "Run per-harness memory/context audits in parallel (antigravity, claude-code, codex) and synthesize them into one dream-cycle.md artifact."
  )
  .config({ pool: "agents", profile: "read-only" })
  .next(dreamContextInventory)
  .parallel({
    antigravity: dreamHarnessAudit.with((inv) => ({
      ...inv,
      harness: "antigravity" as const,
    })),
    claudeCode: dreamHarnessAudit.with((inv) => ({
      ...inv,
      harness: "claude-code" as const,
    })),
    codex: dreamHarnessAudit.with((inv) => ({
      ...inv,
      harness: "codex" as const,
    })),
  })
  .do(async (reports) => {
    const active = [
      reports.antigravity,
      reports.claudeCode,
      reports.codex,
    ].filter((report) => !report.skipped && report.notes !== null);

    if (active.length === 0) {
      feed.log("Dream Cycle: no harnesses available to synthesize.");
      return {
        artifactVersion: null,
        harnesses: [] as Harness[],
      };
    }

    const combinedNotes = active
      .map(
        (report) =>
          `## ${report.harness} (${report.model ?? "default"})\n\n${report.notes}`
      )
      .join("\n\n---\n\n");

    const synthesis = await durable("dream-cycle-synthesis", async () => {
      const reply = await dreamCycler.generate(
        prompt`Synthesize these per-harness Dream Cycle audits into one unified Markdown report. Highlight agreements, contradictions between harnesses, stale instructions in @AGENTS.md / @docs/CONTEXT-MAP.md, and prioritized maintenance actions:\n\n${combinedNotes}`,
        { signal: AbortSignal.timeout(180_000) }
      );
      if (reply.status !== "complete" || reply.text.trim() === "") {
        throw new Error(
          `Dream Cycle synthesis returned ${reply.status} without a report.`
        );
      }
      return reply.text;
    }, [active.map((report) => [report.harness, report.notes])]);

    const version = await artifact.write("dream-cycle.md", synthesis);
    const harnesses = active.map((report) => report.harness);
    await feed.post({
      artifact: version,
      caption: `Synthesized Dream Cycle across ${harnesses.join(", ")}.`,
      title: `Dream Cycle (${harnesses.length} harness${harnesses.length === 1 ? "" : "es"})`,
    });
    return {
      artifactVersion: version.id,
      harnesses,
    };
  });

export const dreamCycleSchedule = schedule(dreamCycle).at({
  hour: 9,
  weekday: "mon",
});
