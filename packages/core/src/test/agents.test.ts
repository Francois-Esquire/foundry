import {
  metaOf,
  RUNTIME_MODES,
  type RuntimeMode,
  resolveRuntimeMode,
  TOOL_META,
  tagTool,
  tagTools,
  toolPermissionMeta,
} from "@foundry/core/agents";
import type { Tool } from "ai";
import { describe, expect, it } from "vitest";

describe("resolveRuntimeMode", () => {
  it("resolves defaults, ceiling checks, and downward provider clamping across the full mode order", () => {
    expect(resolveRuntimeMode(), "default without options").toBe(
      "approval-required"
    );
    expect(
      resolveRuntimeMode({ ceiling: "approval-required" }),
      "default under tightest ceiling"
    ).toBe("approval-required");

    for (const mode of RUNTIME_MODES) {
      expect(
        resolveRuntimeMode({ ceiling: mode, requested: mode }),
        `exact ceiling match for ${mode}`
      ).toBe(mode);
      expect(
        resolveRuntimeMode({ requested: mode }),
        `unconstrained ${mode}`
      ).toBe(mode);
    }

    const clampCases: [
      string,
      Parameters<typeof resolveRuntimeMode>[0],
      RuntimeMode,
    ][] = [
      [
        "clamps downward to highest supported mode below requested",
        {
          ceiling: "full-access",
          requested: "auto",
          supported: ["full-access", "auto-accept-edits", "approval-required"],
        },
        "auto-accept-edits",
      ],
      [
        "never escalates when provider only supports higher modes",
        {
          requested: "auto-accept-edits",
          supported: ["auto", "full-access"],
        },
        "approval-required",
      ],
      [
        "falls back to approval-required when supported list is empty",
        {
          requested: "full-access",
          supported: [],
        },
        "approval-required",
      ],
      [
        "matches requested when supported directly even in unsorted list",
        {
          ceiling: "full-access",
          requested: "auto",
          supported: ["full-access", "auto"],
        },
        "auto",
      ],
      [
        "ignores unknown supported entries without escalating",
        {
          requested: "auto",
          supported: ["unknown-mode" as RuntimeMode, "auto-accept-edits"],
        },
        "auto-accept-edits",
      ],
    ];
    for (const [label, input, expected] of clampCases) {
      expect(resolveRuntimeMode(input), label).toBe(expected);
    }
  });

  it("rejects requested modes above the environment ceiling and unknown mode values", () => {
    const violations: [RuntimeMode, RuntimeMode][] = [
      ["auto-accept-edits", "approval-required"],
      ["auto", "approval-required"],
      ["auto", "auto-accept-edits"],
      ["full-access", "approval-required"],
      ["full-access", "auto-accept-edits"],
      ["full-access", "auto"],
    ];
    for (const [requested, ceiling] of violations) {
      expect(
        () =>
          resolveRuntimeMode({
            ceiling,
            requested,
            supported: RUNTIME_MODES,
          }),
        `${requested} > ${ceiling}`
      ).toThrow(RangeError);
    }

    expect(Object.isFrozen(RUNTIME_MODES), "RUNTIME_MODES is frozen").toBe(
      true
    );
    expect(() => {
      (RUNTIME_MODES as unknown as string[]).reverse();
    }, "RUNTIME_MODES cannot be mutated").toThrow(TypeError);

    expect(
      () => resolveRuntimeMode({ requested: "bogus" as RuntimeMode }),
      "unknown requested"
    ).toThrow(RangeError);
    expect(
      () => resolveRuntimeMode({ ceiling: "bogus" as RuntimeMode }),
      "unknown ceiling"
    ).toThrow(RangeError);
  });
});

describe("tool metadata", () => {
  it("tags tools with TOOL_META and propagates agentGeneration and experimentalContext through toolPermissionMeta", () => {
    expect(TOOL_META, "shared symbol").toBe(Symbol.for("foundry.tool-meta"));
    const base = { description: "demo" } as unknown as Tool;
    expect(metaOf(base), "untagged tool").toEqual({});
    expect(
      toolPermissionMeta(undefined, {
        agentId: "a1",
        input: {},
        sessionId: "s1",
        toolCallId: "c1",
      }),
      "undefined tool"
    ).toEqual({});

    const seen: unknown[] = [];
    const tagged = tagTool(base, {
      capability: (input, context) => {
        seen.push({ context, input });
        return { kind: "tool.call", source: "declared", tool: "demo" };
      },
      effectLocation: "host",
      source: "declared",
    });
    const set = tagTools({ existing: tagged, plain: base }, "mcp");
    expect(metaOf(set.existing as Tool).source, "existing source kept").toBe(
      "declared"
    );
    expect(metaOf(set.plain as Tool).source, "plain tagged with fallback").toBe(
      "mcp"
    );

    const perm = toolPermissionMeta(tagged, {
      agentGeneration: 7,
      agentId: "agent-1",
      experimentalContext: { traceId: "t-9" },
      input: { path: "a.txt" },
      sessionId: "sess-1",
      toolCallId: "call-1",
    });
    expect(perm.source).toBe("declared");
    expect(perm.capability).toEqual({
      kind: "tool.call",
      source: "declared",
      tool: "demo",
    });
    expect(perm.resolveCapability?.({ path: "b.txt" })).toEqual({
      kind: "tool.call",
      source: "declared",
      tool: "demo",
    });
    expect(seen, "forwards agentGeneration and experimentalContext").toEqual([
      {
        context: {
          agentGeneration: 7,
          agentId: "agent-1",
          experimentalContext: { traceId: "t-9" },
          messages: [],
          sessionId: "sess-1",
          toolCallId: "call-1",
        },
        input: { path: "a.txt" },
      },
      {
        context: {
          agentGeneration: 7,
          agentId: "agent-1",
          experimentalContext: { traceId: "t-9" },
          messages: [],
          sessionId: "sess-1",
          toolCallId: "call-1",
        },
        input: { path: "b.txt" },
      },
    ]);
  });
});
