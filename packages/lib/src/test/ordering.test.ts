import { byCodeUnit } from "@foundry/lib/ordering";
import { expect, it } from "vitest";

it("sorts by code unit whatever the locale, keeping equal keys in place", () => {
  const entries = [
    { path: "a", value: 1 },
    { path: "雪", value: 2 },
    { path: "A", value: 3 },
    { path: "a", value: 4 },
    { path: "é", value: 5 },
  ];
  const compare = byCodeUnit((entry: (typeof entries)[number]) => entry.path);

  expect(
    entries.sort(compare).map((entry) => entry.value),
    "sorted"
  ).toEqual([3, 1, 4, 5, 2]);
  expect(
    compare({ path: "a", value: 0 }, { path: "a", value: 9 }),
    "equal"
  ).toBe(0);
});
