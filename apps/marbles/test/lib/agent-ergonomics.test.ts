import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MetadataValue } from "@foundry/lib/patch";
import { Tasks } from "@foundry/tasks";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import { Output } from "ai";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { agent, skills } from "~/authoring/resources";
import { dispose, setHost } from "~/authoring/runtime";
import { skillResolver } from "~/host/skills";
import { normalizeOutput } from "~/lib/definitions/output";
import { normalizeSkills } from "~/lib/definitions/skills";
import type { OutputSpec, SessionRef } from "~/lib/definitions/types";
import { replyOf } from "~/lib/managers/agent-turns";
import { buildDefinition } from "~/lib/managers/agents";
import { testEngine } from "../helpers/engine";
import { temporaryDirectory } from "../helpers/temporary";

const engines: { dispose(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
  await dispose();
});

const findingsSchema = z.object({
  blockers: z.array(z.object({ file: z.string(), problem: z.string() })),
});
type Findings = z.infer<typeof findingsSchema>;

function customStandardSchema(): StandardSchemaV1<unknown, { score: number }> &
  StandardJSONSchemaV1<unknown, { score: number }> {
  return {
    "~standard": {
      jsonSchema: {
        input: () => ({
          additionalProperties: false,
          properties: { score: { type: "number" } },
          required: ["score"],
          type: "object",
        }),
        output: () => ({
          additionalProperties: false,
          properties: { score: { type: "number" } },
          required: ["score"],
          type: "object",
        }),
      },
      validate(value) {
        if (
          typeof value === "object" &&
          value !== null &&
          "score" in value &&
          typeof value.score === "number"
        ) {
          return { value: { score: value.score } };
        }
        return { issues: [{ message: "expected { score: number }" }] };
      },
      vendor: "custom-test",
      version: 1,
    },
  };
}

function callableStandardSchema(): (() => void) &
  StandardSchemaV1<unknown, { score: number }> &
  StandardJSONSchemaV1<unknown, { score: number }> {
  const base = customStandardSchema();
  const fn = () => undefined;
  return Object.assign(fn, base);
}

describe("agent authoring ergonomics", () => {
  it("accepts Standard Schema directly for output across agent, deferred agent, extend, and session calls alongside AI SDK Output", async () => {
    const scoreSchema = customStandardSchema();
    const arrayOutput = Output.array({ element: z.string() });
    let nextReply = JSON.stringify({
      blockers: [{ file: "src/app.ts", problem: "null deref" }],
    });
    const engine = testEngine({
      print: () => undefined,
      reply: () => nextReply,
    });
    engines.push(engine);
    setHost(engine);

    // 1. Static agent with Zod schema in settings.output
    const staticReviewer = agent({
      name: "static-reviewer",
      prompt: "Review.",
      settings: { output: findingsSchema },
    });
    const staticReply = await staticReviewer.generate("Check diff.");
    expectTypeOf(staticReply.output).toEqualTypeOf<Findings>();
    expect(staticReply.output, "static agent.generate").toEqual({
      blockers: [{ file: "src/app.ts", problem: "null deref" }],
    });

    const staticStream = staticReviewer.stream("Check diff.");
    expectTypeOf(await staticStream.output).toEqualTypeOf<Findings>();
    expect(await staticStream.output, "static agent.stream").toEqual({
      blockers: [{ file: "src/app.ts", problem: "null deref" }],
    });

    // 2. Deferred agent with Zod schema in settings.output
    const deferredReviewer = agent(() => ({
      prompt: "Review.",
      settings: { output: findingsSchema },
    }));
    const deferredReply = await deferredReviewer.generate("Check diff.");
    expectTypeOf(deferredReply.output).toEqualTypeOf<Findings>();
    expect(deferredReply.output, "deferred agent.generate").toEqual({
      blockers: [{ file: "src/app.ts", problem: "null deref" }],
    });

    // 3. Per-turn schema override on agent.generate / agent.stream and session.generate / session.stream
    const plain = agent({ name: "plain", prompt: "Analyze." });
    nextReply = JSON.stringify({ score: 9 });

    const turnReply = await plain.generate("Score this.", {
      output: scoreSchema,
    });
    expectTypeOf(turnReply.output).toEqualTypeOf<{ score: number }>();
    expect(turnReply.output, "agent.generate custom standard schema").toEqual({
      score: 9,
    });

    const turnStream = plain.stream("Score this.", { output: scoreSchema });
    expectTypeOf(await turnStream.output).toEqualTypeOf<{ score: number }>();
    expect(
      await turnStream.output,
      "agent.stream custom standard schema"
    ).toEqual({ score: 9 });

    const session = await plain.session();
    nextReply = JSON.stringify({
      blockers: [{ file: "a.ts", problem: "leak" }],
    });
    const sessionReply = await session.generate("Review.", {
      output: findingsSchema,
    });
    expectTypeOf(sessionReply.output).toEqualTypeOf<Findings>();
    expect(sessionReply.output, "session.generate zod schema").toEqual({
      blockers: [{ file: "a.ts", problem: "leak" }],
    });

    const sessionStream = session.stream("Review.", {
      output: findingsSchema,
    });
    expectTypeOf(await sessionStream.output).toEqualTypeOf<Findings>();
    expect(await sessionStream.output, "session.stream zod schema").toEqual({
      blockers: [{ file: "a.ts", problem: "leak" }],
    });

    // 4. extend({ settings: { output: schema } })
    const extended = plain.extend({ settings: { output: scoreSchema } });
    nextReply = JSON.stringify({ score: 4 });
    const extendedReply = await extended.generate("Score.");
    expectTypeOf(extendedReply.output).toEqualTypeOf<{ score: number }>();
    expect(extendedReply.output, "extended agent with schema").toEqual({
      score: 4,
    });

    // 5. AI SDK Output adapters continue to work seamlessly
    nextReply = JSON.stringify({ elements: ["a", "b"] });
    const arrayReply = await plain.generate("List.", { output: arrayOutput });
    expectTypeOf(arrayReply.output).toEqualTypeOf<string[]>();
    expect(arrayReply.output, "AI SDK Output.array").toEqual(["a", "b"]);

    // 6. Callable Standard Schema (e.g. ArkType-style function schema)
    const callableSchema = callableStandardSchema();
    nextReply = JSON.stringify({ score: 7 });
    const callableReply = await plain.generate("Score via callable.", {
      output: callableSchema,
    });
    expectTypeOf(callableReply.output).toEqualTypeOf<{ score: number }>();
    expect(callableReply.output, "callable standard schema").toEqual({
      score: 7,
    });

    // 7. Standard Schema without ~standard.jsonSchema fails eagerly with actionable error
    const withoutJsonSchema: StandardSchemaV1<unknown, { ok: boolean }> = {
      "~standard": {
        validate: () => ({ value: { ok: true } }),
        vendor: "plain-validator",
        version: 1,
      },
    };
    expect(
      () => normalizeOutput(withoutJsonSchema as unknown as OutputSpec),
      "missing jsonSchema converter throws"
    ).toThrow(
      'output schema from vendor "plain-validator" must implement Standard JSON Schema'
    );

    // 8. Invalid output against Standard Schema fails validation
    nextReply = JSON.stringify({ score: "not-a-number" });
    await expect(
      plain.generate("Bad score.", { output: scoreSchema }),
      "invalid structured output rejects"
    ).rejects.toThrow();

    // 9. Durable replay output re-validates against the supplied output schema
    const replayedMessage = {
      createdAt: Date.now(),
      id: "msg-replay-1",
      metadata: { output: { score: 11 } },
      parts: [{ text: JSON.stringify({ score: 11 }), type: "text" as const }],
      role: "assistant" as const,
      sessionId: "sess-replay-1",
      status: "complete" as const,
      updatedAt: Date.now(),
    };
    const validReplay = await replyOf(replayedMessage, scoreSchema);
    expect(validReplay.output, "valid replayed output").toEqual({ score: 11 });

    const invalidReplayMessage = {
      ...replayedMessage,
      metadata: { output: { score: "bad" } },
      parts: [
        { text: JSON.stringify({ score: "bad" }), type: "text" as const },
      ],
    };
    await expect(
      replyOf(invalidReplayMessage, scoreSchema),
      "invalid replayed output rejects"
    ).rejects.toThrow("Replayed output failed schema validation");
  });

  it("accepts a skills array directly on static and deferred agents", async () => {
    const workspace = temporaryDirectory("marbles-skills-array-");
    const home = temporaryDirectory("marbles-skills-home-");
    mkdirSync(join(workspace, "extra/lint"), { recursive: true });
    writeFileSync(
      join(workspace, "extra/lint/SKILL.md"),
      "---\nname: lint\ndescription: Lint code\n---\nRun lint."
    );
    const resolve = skillResolver({ home, workspace });

    const defined = skills.define({
      manifest:
        "---\nname: defined-skill\ndescription: Defined\n---\nCheck edge cases.",
    });
    const rawSource = {
      manifest:
        "---\nname: raw-source\ndescription: Raw\n---\nVerify invariants.",
    };

    const staticAgent = agent({
      name: "with-array",
      prompt: "Review.",
      skills: [defined, rawSource, "./extra/*"],
    });
    const resolvedStatic = await resolve(staticAgent.skills, workspace);
    expect(
      resolvedStatic.map((s) => s.name).sort(),
      "static agent skills array"
    ).toEqual(["defined-skill", "lint", "raw-source"]);

    const emptyAgent = agent({
      name: "empty-skills",
      prompt: "Review.",
      skills: [],
    });
    expect(emptyAgent.skills?.kind, "empty array becomes SkillSet").toBe(
      "skills"
    );
    expect(await resolve(emptyAgent.skills, workspace), "empty skills").toEqual(
      []
    );

    const engine = testEngine({
      print: () => undefined,
      reply: ({ prompt }) => prompt,
    });
    engines.push(engine);
    setHost(engine);
    const deferred = agent(() => ({
      prompt: "Review.",
      skills: [defined, rawSource],
    }));
    const reply = await deferred.generate("Go.");
    expect(reply.text, "deferred agent skills array").toContain(
      "defined-skill"
    );
    expect(reply.text, "deferred agent raw source").toContain("raw-source");

    expect(
      () =>
        normalizeSkills(
          "./skills/*" as unknown as Parameters<typeof normalizeSkills>[0]
        ),
      "rejects non-SkillSet string"
    ).toThrow("skills must be a SkillSet");
    expect(
      () =>
        normalizeSkills({} as unknown as Parameters<typeof normalizeSkills>[0]),
      "rejects arbitrary object"
    ).toThrow("skills must be a SkillSet");
  });

  it("clears inherited model on deferred agent extend when provider changes without explicit model", () => {
    const base = agent(() => ({ prompt: "Review." })).extend({
      model: "claude-opus-4.7",
      provider: "claude-code",
    });

    const sameProvider = base.extend({ provider: "claude-code" });
    expect(sameProvider.model, "same provider keeps model").toBe(
      "claude-opus-4.7"
    );

    const switched = base.extend({ provider: "codex" });
    expect(switched.provider, "switched provider").toBe("codex");
    expect(switched.model, "switched provider drops model").toBeUndefined();
    expect("model" in { ...switched }, "model key omitted").toBe(false);

    const switchedWithModel = base.extend({
      model: "gpt-5.5",
      provider: "codex",
    });
    expect(switchedWithModel, "explicit model honored").toMatchObject({
      model: "gpt-5.5",
      provider: "codex",
    });
  });

  it("does not leak prior provider's model when building a deferred agent extended to a new provider with a kept route", async () => {
    const seenRoutes: { model?: string; provider?: string }[] = [];
    const deferred = agent((route) => {
      seenRoutes.push({ ...route });
      return { prompt: "Review." };
    });
    const switched = deferred.extend({ provider: "codex" });
    const built = await buildDefinition(switched, {
      model: "claude-opus-4.7",
      provider: "claude-code",
    });
    expect(seenRoutes, "recipe receives cleared model").toEqual([
      { provider: "codex" },
    ]);
    expect(built.provider, "built provider").toBe("codex");
    expect(built.model, "built model cleared").toBeUndefined();
  });

  it("makes SessionRef cleanly JSON-serializable and directly assignable to task metadata", async () => {
    const engine = testEngine({
      print: () => undefined,
      reply: () => "ok",
    });
    engines.push(engine);
    setHost(engine);

    const reviewer = agent({ name: "reviewer", prompt: "Review." });
    const session = await reviewer.session();

    // Type-level assignability without casts or JSON round-tripping, while preserving closed excess-property checks
    const asMetadata: MetadataValue = session.ref;
    const asRecord: Record<string, unknown> = session.ref;
    expectTypeOf(session.ref).toExtend<MetadataValue>();
    expect(asMetadata).toBe(session.ref);
    expect(asRecord.id).toBe(session.ref.id);

    // @ts-expect-error SessionRef rejects unknown excess properties
    const invalidRef: SessionRef = { id: "sess-bad", unknownKey: 123 };
    expect(invalidRef.id).toBe("sess-bad");

    // Runtime round-trip through real Tasks store (strict plainJson check)
    const taskStore = new Tasks({ store: new MemoryTaskStore() });
    const created = await taskStore.create({
      metadata: { reviewer: session.ref },
      title: "Verify PR",
    });
    expect(created.metadata.reviewer, "tasks.create metadata").toEqual(
      session.ref
    );

    const updated = await taskStore.update(created.id, {
      metadata: { reviewer: session.ref },
    });
    expect(updated.metadata.reviewer, "tasks.update metadata").toEqual(
      session.ref
    );

    // Also verify a SessionRef with explicit input and optional undefined omits undefined at boundary
    const withInput: SessionRef = {
      id: "sess-1",
      input: { area: "auth", round: 2 },
      model: "gpt-5.5",
      provider: "codex",
    };
    const updatedWithInput = await taskStore.update(created.id, {
      metadata: { reviewer: { ...withInput, instance: undefined } },
    });
    expect(updatedWithInput.metadata.reviewer, "SessionRef with input").toEqual(
      withInput
    );
  });
});
