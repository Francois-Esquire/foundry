import { generateId } from "@foundry/lib/id";
import { expect, it } from "vitest";

const HEX_ID = /^[0-9a-f]{32}$/;

it("mints ids that sort by time, take a prefix, and differ under the system clock", () => {
  const zero = (bytes: Uint8Array) => bytes.fill(0);
  const ones = (bytes: Uint8Array) => bytes.fill(255);
  const minted = [
    generateId({ now: () => 1_700_000_000_001, random: zero }),
    generateId({ now: () => 1_700_000_000_000, random: ones }),
    generateId({ now: () => 1_700_000_000_000, random: zero }),
  ];

  expect([...minted].sort(), "time order").toEqual([
    minted[2],
    minted[1],
    minted[0],
  ]);
  expect(minted[1], "random tail").toBe(
    `${(1_700_000_000_000).toString(16).padStart(12, "0")}${"ff".repeat(10)}`
  );
  expect(
    generateId({ now: () => 0, prefix: "msg", random: zero }),
    "prefix"
  ).toBe(`msg_${"0".repeat(32)}`);
  expect(
    generateId({ now: () => -50, random: zero }),
    "clock before epoch"
  ).toBe("0".repeat(32));
  const live = [generateId(), generateId()];
  expect(
    live.every((id) => HEX_ID.test(id)),
    "system ids"
  ).toBe(true);
  expect(new Set(live).size, "system ids differ").toBe(2);
});
