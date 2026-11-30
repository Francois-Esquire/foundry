import {
  closeInstance,
  createInstanceRegistry,
  instanceGone,
  openInstance,
  sameInstance,
} from "@foundry/lib/instance-identity";
import { expect, it } from "vitest";

const START = "ps:Sun Nov 15 08:00:00 2026";
const SELF = { pid: 1001, started: START };
const OTHER = { pid: 2002, started: START };

it("tells live engine instances in this process from ones that closed or lived elsewhere", () => {
  const ids = ["inst-1", "inst-2"];
  const registry = createInstanceRegistry({ id: () => ids.shift() ?? "spent" });
  const one = registry.open(SELF);
  const two = registry.open(SELF);
  const named = registry.open(SELF, "named");

  expect([one.instanceId, two.instanceId, named.instanceId], "ids").toEqual([
    "inst-1",
    "inst-2",
    "named",
  ]);
  expect(
    registry.isGone(one, SELF, () => true),
    "open instance"
  ).toBe(false);
  expect(
    registry.isGone({ ...SELF, instanceId: "elsewhere" }, SELF, () => false),
    "closed or unknown instance of this process"
  ).toBe(true);
  expect(
    registry.isGone(SELF, SELF, () => true),
    "this process itself"
  ).toBe(false);
  expect(
    [
      registry.isGone(OTHER, SELF, () => true),
      registry.isGone(OTHER, SELF, () => false),
    ],
    "another process, as the process check says"
  ).toEqual([true, false]);
  registry.close(one);
  expect(
    registry.isGone(one, SELF, () => false),
    "after close"
  ).toBe(true);
  expect(
    registry.isGone(two, SELF, () => true),
    "sibling still open"
  ).toBe(false);
  expect(
    createInstanceRegistry().isGone(two, SELF, () => false),
    "another registry"
  ).toBe(true);
  expect(
    [
      sameInstance(two, { ...SELF, instanceId: "inst-2" }),
      sameInstance(two, SELF),
      sameInstance(two, { ...SELF, instanceId: "inst-1" }),
      sameInstance(two, { ...OTHER, instanceId: "inst-2" }),
    ],
    "same instance"
  ).toEqual([true, true, false, false]);

  const shared = openInstance(SELF);
  expect(
    instanceGone(shared, SELF, () => true),
    "default registry"
  ).toBe(false);
  closeInstance(shared);
  expect(
    instanceGone(shared, SELF, () => false),
    "default after close"
  ).toBe(true);
  expect(
    openInstance(SELF, "chosen").instanceId,
    "default registry, chosen id"
  ).toBe("chosen");
});
