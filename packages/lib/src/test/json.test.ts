import { digestJson, sha256Hex } from "@foundry/lib/digest";
import { canonicalizeJson } from "@foundry/lib/json";
import { expect, it } from "vitest";

const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

it("canonicalizes and digests a document so equal content always hashes the same", async () => {
  const one = { a: { y: { x: "é" }, z: 1 }, b: [1, "two", true, null] };
  const other = { a: { y: { x: "é" }, z: 1 }, b: [1, "two", true, null] };
  const bare = Object.assign(Object.create(null), { k: false });
  const shared = { s: 1 };

  expect(canonicalizeJson(one), "canonical").toBe(
    '{"a":{"y":{"x":"é"},"z":1},"b":[1,"two",true,null]}'
  );
  expect(canonicalizeJson(other), "same canonical").toBe(canonicalizeJson(one));
  expect(canonicalizeJson(bare), "null prototype").toBe('{"k":false}');
  expect(canonicalizeJson([shared, shared]), "shared twice").toBe(
    '[{"s":1},{"s":1}]'
  );
  const sparse = new Array<number>(3);
  sparse[0] = 1;
  sparse[2] = 3;
  expect(canonicalizeJson(sparse), "sparse array matches JSON.stringify").toBe(
    JSON.stringify(sparse)
  );
  expect(canonicalizeJson(new Array(2)), "empty holes serialize as null").toBe(
    "[null,null]"
  );
  expect(
    canonicalizeJson([1, undefined, 3]),
    "undefined array elements serialize as null"
  ).toBe("[1,null,3]");
  expect(await digestJson(one), "digest").toBe(await digestJson(other));
  expect(await digestJson(one), "digest of canonical text").toBe(
    await sha256Hex(canonicalizeJson(one))
  );
  expect(await sha256Hex(""), "empty").toBe(EMPTY_SHA256);

  const bytes = new TextEncoder().encode("xabcx");
  const view = bytes.subarray(1, 4);
  expect(await sha256Hex(view), "byte view").toBe(await sha256Hex("abc"));
  expect(await sha256Hex(new TextEncoder().encode("abc")), "bytes").toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const [value, message] of [
    [Number.NaN, "cannot canonicalize non-finite number: NaN"],
    [
      Number.POSITIVE_INFINITY,
      "cannot canonicalize non-finite number: Infinity",
    ],
    [undefined, 'cannot canonicalize unsupported value of type "undefined"'],
    [1n, 'cannot canonicalize unsupported value of type "bigint"'],
    [cyclic, "cannot canonicalize a circular structure"],
    [new Date(0), "cannot canonicalize a non-plain object"],
  ] as const) {
    expect(() => canonicalizeJson(value), message).toThrow(message);
  }
  await expect(
    digestJson({ when: new Date(0) }),
    "digest refusal"
  ).rejects.toThrow("cannot canonicalize a non-plain object");
});
