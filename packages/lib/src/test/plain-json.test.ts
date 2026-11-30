import { ownedEvents, ownedWrite, plainJson } from "@foundry/lib/plain-json";
import { expect, it } from "vitest";

function holed(): unknown[] {
  const array: unknown[] = [];
  array[1] = 1;
  return array;
}

function accessor(target: object, key: PropertyKey, onRead: () => void) {
  Object.defineProperty(target, key, {
    enumerable: true,
    get: () => {
      onRead();
      return 1;
    },
  });
  return target;
}

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return (error as Error).message;
  }
  return "accepted";
}

it("takes ownership of a store write: events as plain JSON, the rest cloned", () => {
  const write = {
    events: [{ at: 1, payload: { tags: ["a"] }, type: "created" }],
    puts: [{ at: new Date(0), id: "a" }],
  };
  const owned = ownedWrite(write);

  expect(owned, "owned").toStrictEqual(write);
  expect(owned.events, "events copied").not.toBe(write.events);
  expect(owned.puts[0], "rest cloned").not.toBe(write.puts[0]);
  expect(owned.puts.at(0)?.at, "rest keeps Dates").toStrictEqual(new Date(0));
  expect(
    "events" in
      ownedWrite<{ events?: unknown[]; puts: unknown[] }>({ puts: [] }),
    "no events field"
  ).toBe(false);
  expect(ownedEvents(undefined), "no events").toBeUndefined();

  const value = { a: [1, "two", true, null], b: { c: 3 } };
  const copy = plainJson("value", value) as typeof value;
  expect(copy, "plain copy").toStrictEqual(value);
  expect([copy === value, copy.a === value.a], "each part its own").toEqual([
    false,
    false,
  ]);
  const shared = { x: 1 };
  expect(plainJson("v", [shared, shared]), "shared twice").toStrictEqual([
    shared,
    shared,
  ]);
  const proto = plainJson("v", JSON.parse('{"__proto__":{"x":1}}')) as object;
  expect(
    [Object.keys(proto), Object.getPrototypeOf(proto) === Object.prototype],
    "own __proto__ kept as data"
  ).toEqual([["__proto__"], true]);
});

it("refuses values with no plain JSON form, naming where", () => {
  let read = false;
  const onRead = () => {
    read = true;
  };
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const refusals: [() => unknown, string][] = [
    [
      () => plainJson("v", Number.NaN),
      "v must be a finite number other than -0",
    ],
    [() => plainJson("v", -0), "v must be a finite number other than -0"],
    [() => plainJson("v", 1n), "v has no JSON form (bigint)"],
    [() => plainJson("v", undefined), "v has no JSON form (undefined)"],
    [() => plainJson("v", { f: () => 1 }), "v.f has no JSON form (function)"],
    [
      () => plainJson("v", new Date(0)),
      "v must be a plain object whose own properties are all enumerable",
    ],
    [
      () => plainJson("v", { [Symbol("s")]: 1 }),
      "v must be a plain object whose own properties are all enumerable",
    ],
    [() => plainJson("v", holed()), "v[0] is a hole in an array"],
    [
      () => plainJson("v", holed(), { forbidAccessors: true }),
      "v[0] is a hole in an array",
    ],
    [
      () => plainJson("v", Object.assign([1], { extra: 2 })),
      "v must be a plain array holding only its entries",
    ],
    [
      () => plainJson("v", Object.assign([1], { [Symbol("s")]: 2 })),
      "v must be a plain array holding only its entries",
    ],
    [() => plainJson("v", cyclic), "v.self contains itself"],
    [
      () =>
        plainJson("v", JSON.parse('{"__proto__":{}}'), { forbidProto: true }),
      'v must not define own "__proto__" property',
    ],
    [
      () =>
        plainJson("v", accessor({}, "x", onRead), { forbidAccessors: true }),
      "v.x must be a plain data property",
    ],
    [
      () => plainJson("v", accessor([1], 0, onRead), { forbidAccessors: true }),
      "v[0] must be a plain data property",
    ],
    [() => ownedEvents({}), "events must be an array"],
    [
      () => ownedEvents([{ at: new Date(0) }]),
      "events[0].at must be a plain object whose own properties are all enumerable",
    ],
  ];

  expect(
    refusals.map(([work]) => refusal(work)),
    "refusals"
  ).toEqual(refusals.map(([, message]) => message));
  expect(read, "no getter invoked").toBe(false);
});
