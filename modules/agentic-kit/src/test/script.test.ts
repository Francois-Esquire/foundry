import {
  extractLiveNarration,
  parseEditScript,
} from "@foundry/agentic-kit/command";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const sampleEditSchema = z.strictObject({
  block: z.string().min(1),
  op: z.literal("replace"),
  text: z.string(),
});

describe("parseEditScript and extractLiveNarration", () => {
  it("parses valid fenced JSON at start or after prose and rejects malformed fences without NDJSON fallback", () => {
    const fencedArray = parseEditScript(
      '```json\n[{"op":"replace","block":"b1","text":"A"},{"op":"replace","block":"b2","text":"B"}]\n```',
      sampleEditSchema
    );
    expect(fencedArray.kind, "valid fenced array").toBe("script");
    if (fencedArray.kind === "script") {
      expect(fencedArray.edits.length).toBe(2);
      expect(fencedArray.narration).toEqual([]);
      expect(fencedArray.rejectedLines).toEqual([]);
    }

    const fencedObject = parseEditScript(
      '```json\n{"op":"replace","block":"b1","text":"Single"}\n```',
      sampleEditSchema
    );
    expect(fencedObject).toEqual({
      edits: [{ block: "b1", op: "replace", text: "Single" }],
      kind: "script",
      narration: [],
      rejectedLines: [],
    });

    const proseThenFence = parseEditScript(
      'Tightening the intro:\n```json\n[{"op":"replace","block":"b1","text":"Crisp"}]\n```\nAll done.',
      sampleEditSchema
    );
    expect(proseThenFence, "prose surrounding valid fence").toEqual({
      edits: [{ block: "b1", op: "replace", text: "Crisp" }],
      kind: "script",
      narration: ["Tightening the intro:", "All done."],
      rejectedLines: [],
    });

    const truncatedAtStart = parseEditScript(
      '```json\n[\n{"op":"replace","block":"b1","text":"Partial"}',
      sampleEditSchema
    );
    expect(truncatedAtStart.kind, "truncated fence fails strictly").toBe(
      "invalid-fence"
    );
    expect(truncatedAtStart.rejectedLines.length).toBe(1);

    const proseThenBrokenFence = parseEditScript(
      'Here are the edits:\n```json\n[\n{"op":"replace","block":"b1","text":"Must not apply"}',
      sampleEditSchema
    );
    expect(
      proseThenBrokenFence.kind,
      "prose followed by broken fence never falls back to NDJSON"
    ).toBe("invalid-fence");
    expect(proseThenBrokenFence.rejectedLines.length).toBe(1);

    const proseThenInvalidJsonFence = parseEditScript(
      'Applying changes:\n```json\n{"op":"replace","block":"b1",\n```',
      sampleEditSchema
    );
    expect(
      proseThenInvalidJsonFence.kind,
      "invalid JSON inside fence after prose fails strictly"
    ).toBe("invalid-fence");

    const partialInvalidFence = parseEditScript(
      '```json\n[{"op":"replace","block":"b1","text":"Ok"},{"op":"replace","block":"b2","bad":1}]\n```',
      sampleEditSchema
    );
    expect(
      partialInvalidFence.kind,
      "schema failure in fenced array invalidates whole fence"
    ).toBe("invalid-fence");
    expect(partialInvalidFence.rejectedLines.length).toBe(1);

    const multipleFences = parseEditScript(
      '```json\n{"op":"replace","block":"b1","text":"A"}\n```\n```json\n{"op":"replace","block":"b2","text":"B"}\n```',
      sampleEditSchema
    );
    expect(multipleFences.kind, "multiple fenced blocks rejected").toBe(
      "invalid-fence"
    );
  });

  it("parses NDJSON scripts with narration, rejected lines, and inline backticks inside JSON strings", () => {
    const empty = parseEditScript("   \n  ", sampleEditSchema);
    expect(empty).toEqual({
      edits: [],
      kind: "script",
      narration: [],
      rejectedLines: [],
    });

    const ndjson = parseEditScript(
      'Note: starting\n{not-json\n{"op":"replace","block":"b1","text":"Use ```ts code``` here"}\n{"op":"replace","block":"b2","extra":true}',
      sampleEditSchema
    );
    expect(ndjson.kind, "inline backticks inside JSON stay NDJSON").toBe(
      "script"
    );
    if (ndjson.kind === "script") {
      expect(ndjson.narration).toEqual(["Note: starting"]);
      expect(ndjson.edits).toEqual([
        { block: "b1", op: "replace", text: "Use ```ts code``` here" },
      ]);
      expect(ndjson.rejectedLines.length).toBe(2);
    }

    expect(
      extractLiveNarration(
        'Reviewing...\n```json\n[\n  "not narration"\n]\n```\nFinished.'
      ),
      "live narration ignores lines inside fenced blocks"
    ).toEqual(["Reviewing...", "Finished."]);
  });
});
