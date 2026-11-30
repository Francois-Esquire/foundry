import { describe, expect, it } from "vitest";
import {
  applyFiles,
  holdAll,
  reconcileProposal,
  withConflicts,
} from "~/app/modules/proposal";

describe("proposal reconciliation", () => {
  it("applies non-conflicting edits and deletions cleanly", () => {
    const base = { "a.ts": "v1", "b.ts": "keep", "c.ts": "drop" };
    const draft = { "a.ts": "v1", "b.ts": "user-edit", "c.ts": "drop" };
    const proposal = { "a.ts": "v2", "c.ts": null, "d.ts": "new" };

    const { changes, conflicts } = reconcileProposal(
      "turn-1",
      draft,
      base,
      proposal
    );
    expect(conflicts).toEqual([]);
    expect(changes).toEqual({ "a.ts": "v2", "c.ts": null, "d.ts": "new" });

    expect(applyFiles(draft, changes)).toEqual({
      "a.ts": "v2",
      "b.ts": "user-edit",
      "d.ts": "new",
    });
  });

  it("holds conflicting files when draft and proposal diverge from base", () => {
    const base = { "a.ts": "v1" };
    const draft = { "a.ts": "user-v2" };
    const proposal = { "a.ts": "agent-v2" };

    const { changes, conflicts } = reconcileProposal(
      "turn-1",
      draft,
      base,
      proposal
    );
    expect(changes).toEqual({});
    expect(conflicts).toEqual([
      {
        base: "v1",
        draft: "user-v2",
        path: "a.ts",
        proposal: "agent-v2",
        turnId: "turn-1",
      },
    ]);
  });

  it("replaces earlier conflicts on the same path and holds all differing files for manual resolution", () => {
    const held = holdAll(
      "turn-2",
      { "a.ts": "draft", "same.ts": "identical" },
      {
        base: { "a.ts": "old", "same.ts": "old" },
        proposal: { "a.ts": "proposed", "same.ts": "identical" },
      }
    );
    expect(held).toEqual([
      {
        base: "old",
        draft: "draft",
        path: "a.ts",
        proposal: "proposed",
        turnId: "turn-2",
      },
    ]);

    const merged = withConflicts(
      [
        {
          base: "v0",
          draft: "earlier",
          path: "a.ts",
          proposal: "older-prop",
          turnId: "turn-2",
        },
        {
          base: "v0",
          draft: "other",
          path: "b.ts",
          proposal: "b-prop",
          turnId: "turn-1",
        },
      ],
      held
    );
    expect(merged).toHaveLength(2);
    expect(merged.find((entry) => entry.path === "a.ts")?.proposal).toBe(
      "proposed"
    );
  });
});
