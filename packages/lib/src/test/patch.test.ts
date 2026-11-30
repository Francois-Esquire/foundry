import {
  applyNullablePatch,
  cloneMetadataPatch,
  mergeMetadata,
} from "@foundry/lib/patch";
import { expect, it } from "vitest";

function getter(value: unknown): object {
  const target = {};
  Object.defineProperty(target, "x", { enumerable: true, get: () => value });
  return target;
}

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
  return "accepted";
}

it("patches an entity's metadata through create, updates, and deletes", () => {
  const created = mergeMetadata<{ tracking?: object }>(undefined, {
    owner: "ana",
    tags: ["q4", null, 1],
    tracking: { id: 7, nil: null },
    unset: undefined,
  });
  expect(created, "created").toStrictEqual({
    owner: "ana",
    tags: ["q4", null, 1],
    tracking: { id: 7, nil: null },
  });

  const patch = { owner: null, review: { by: "bo" }, tags: undefined };
  const queued = cloneMetadataPatch(patch);
  expect(queued, "queued patch keeps deletions").toStrictEqual({
    owner: null,
    review: { by: "bo" },
  });
  expect(queued.review, "queued patch is a copy").not.toBe(patch.review);

  const updated = mergeMetadata<{ tracking?: object }>(created, queued);
  expect(updated, "updated").toStrictEqual({
    review: { by: "bo" },
    tags: ["q4", null, 1],
    tracking: { id: 7, nil: null },
  });
  expect(updated.tracking, "base copied").not.toBe(created.tracking);
  expect(mergeMetadata(updated, undefined), "no patch").toStrictEqual(updated);
  expect(mergeMetadata(undefined, undefined), "nothing at all").toStrictEqual(
    {}
  );

  expect(
    [
      applyNullablePatch("draft", undefined),
      applyNullablePatch("draft", null),
      applyNullablePatch("draft", "final"),
      applyNullablePatch<string | null>(null, undefined),
    ],
    "nullable scalar"
  ).toEqual(["draft", null, "final", null]);
});

it("refuses metadata that is not plain JSON, naming where", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const refusals: [string, () => unknown, string][] = [
    [
      "own __proto__",
      () => mergeMetadata({}, JSON.parse('{"__proto__":{"polluted":true}}')),
      'TypeError: metadata must not define own "__proto__" property',
    ],
    [
      "nested __proto__",
      () =>
        mergeMetadata({}, JSON.parse('{"nested":{"__proto__":{"p":true}}}')),
      'TypeError: metadata.nested must not define own "__proto__" property',
    ],
    [
      "getter",
      () => mergeMetadata({}, getter(1) as never),
      "TypeError: metadata.x must be a plain data property",
    ],
    [
      "nested getter",
      () => mergeMetadata({}, { nested: getter(2) as never }),
      "TypeError: metadata.nested.x must be a plain data property",
    ],
    [
      "cycle",
      () => mergeMetadata({}, { cyclic: cyclic as never }),
      "TypeError: metadata.cyclic.self contains itself",
    ],
    [
      "Date patch",
      () => mergeMetadata({}, new Date() as never),
      "TypeError: metadata must be a plain object whose own properties are all enumerable",
    ],
    [
      "Date base",
      () => mergeMetadata(new Date() as never, {}),
      "TypeError: metadata must be a plain object whose own properties are all enumerable",
    ],
    [
      "NaN",
      () => mergeMetadata({}, { bad: Number.NaN }, { label: "task.metadata" }),
      "TypeError: task.metadata.bad must be a finite number other than -0",
    ],
    [
      "-0 in base",
      () => mergeMetadata({ bad: -0 }, {}),
      "TypeError: metadata.bad must be a finite number other than -0",
    ],
    [
      "clone of NaN",
      () => cloneMetadataPatch({ bad: Number.NaN }),
      "TypeError: metadata.bad must be a finite number other than -0",
    ],
    [
      "clone of an array",
      () => cloneMetadataPatch([] as never, { label: "patch" }),
      "TypeError: patch must be a plain object whose own properties are all enumerable",
    ],
  ];

  expect(
    refusals.map(([what, work]) => [what, refusal(work)]),
    "refusals"
  ).toEqual(refusals.map(([what, , message]) => [what, message]));
});
