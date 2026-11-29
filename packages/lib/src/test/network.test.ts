import {
  DESTINATION_PORTS_MAX,
  DNS_HOST_NAME_MAX_LENGTH,
  DNS_HOST_NAME_PATTERN,
  PORT_MAX,
  PORT_MIN,
} from "@foundry/lib/network";
import { expect, it } from "vitest";

it("tells a destination host name and port apart from what is not one", () => {
  const hosts = [
    ["api.example.com", true],
    ["a.b-c.io", true],
    [`${"a".repeat(63)}.com`, true],
    [`${"a".repeat(64)}.com`, false],
    ["localhost", false],
    ["Example.com", false],
    ["-bad.com", false],
    ["bad-.com", false],
    ["example.1com", false],
    ["192.168.0.1", false],
  ] as const;
  const accepted = (host: string) =>
    host.length <= DNS_HOST_NAME_MAX_LENGTH && DNS_HOST_NAME_PATTERN.test(host);

  expect(
    hosts.map(([host]) => [host, accepted(host)]),
    "host names"
  ).toEqual(hosts);
  expect(accepted(`${"a.".repeat(127)}io`), "too long").toBe(false);
  expect([PORT_MIN, PORT_MAX, DESTINATION_PORTS_MAX], "limits").toEqual([
    1, 65_535, 32,
  ]);
});
