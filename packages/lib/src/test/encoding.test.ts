import {
  base64ToBytes,
  bytesToBase64,
  decodeText,
  decodeUtf8,
} from "@foundry/lib/encoding";
import { expect, it } from "vitest";

it("decodes text, refuses malformed or binary bytes, and round-trips base64", () => {
  for (const text of ["", "héllo 雪 🌱", "first\nsecond"]) {
    const bytes = new TextEncoder().encode(text);
    expect([decodeUtf8(bytes), decodeText(bytes)], `text ${text}`).toEqual([
      text,
      text,
    ]);
  }
  for (const malformed of [[0xff], [0xc3], [0xc0, 0x80], [0xed, 0xa0, 0x80]]) {
    const bytes = new Uint8Array(malformed);
    expect(
      [decodeUtf8(bytes), decodeText(bytes)],
      `malformed ${malformed.join(",")}`
    ).toEqual([null, null]);
  }
  const nul = new Uint8Array([97, 0, 98]);
  expect([decodeUtf8(nul), decodeText(nul)], "NUL is UTF-8, not text").toEqual([
    "a\0b",
    null,
  ]);

  const binary = new Uint8Array([0, 1, 127, 128, 254, 255]);
  expect(bytesToBase64(binary), "base64 out").toBe("AAF/gP7/");
  expect(base64ToBytes(bytesToBase64(binary)), "base64 round trip").toEqual(
    binary
  );
  expect(base64ToBytes(""), "empty").toEqual(new Uint8Array());
});
