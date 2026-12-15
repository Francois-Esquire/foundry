import { runAfterCommit, StorageApplicationError } from "@foundry/core/storage";
import { describe, expect, it } from "vitest";

class SubclassApplicationError extends StorageApplicationError {
  readonly code = "sub";
}

describe("runAfterCommit", () => {
  it("wraps a single non-StorageApplicationError callback failure in StorageApplicationError while preserving subclasses and running every callback", async () => {
    const ran: string[] = [];
    const plain = new Error("hook failed");
    const single = await runAfterCommit([
      () => {
        ran.push("first");
        return Promise.reject(plain);
      },
      () => {
        ran.push("second");
        return Promise.resolve();
      },
    ]).catch((error: unknown) => error);

    expect(ran, "all callbacks ran").toEqual(["first", "second"]);
    expect(single, "wrapped as StorageApplicationError").toBeInstanceOf(
      StorageApplicationError
    );
    expect(single, "committed flag and original cause").toMatchObject({
      cause: plain,
      committed: true,
    });

    const sub = new SubclassApplicationError("already wrapped");
    const preserved = await runAfterCommit([() => Promise.reject(sub)]).catch(
      (error: unknown) => error
    );
    expect(preserved, "StorageApplicationError subclass preserved").toBe(sub);

    const first = new Error("one");
    const second = new Error("two");
    const multiple = await runAfterCommit([
      () => Promise.reject(first),
      () => Promise.reject(second),
    ]).catch((error: unknown) => error);
    expect(multiple, "multiple failures wrapped").toBeInstanceOf(
      StorageApplicationError
    );
    expect((multiple as Error).cause, "aggregate cause").toBeInstanceOf(
      AggregateError
    );
    expect(((multiple as Error).cause as AggregateError).errors).toEqual([
      first,
      second,
    ]);
  });
});
