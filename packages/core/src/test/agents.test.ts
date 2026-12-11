import {
  RUNTIME_MODES,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/core/agents";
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
