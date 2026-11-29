import {
  createResourceUrl,
  formatResourceUrl,
  isFilesystemPathWithin,
  joinFilesystemPath,
  lastPathSegment,
  normalizePosixPath,
  normalizeStoragePath,
  parseResourcePath,
  parseResourceUrl,
  ResourceUriError,
  resolvePosixPath,
  resourcePaths,
} from "@foundry/lib/paths";
import { expect, it } from "vitest";

const ENCODED_ARTIFACT = /^app:\/\/id-[0-9a-f.]+\.artifact\/$/;

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
  return "accepted";
}

it("joins, bounds, and normalizes workspace and sandbox paths", () => {
  expect(
    [
      joinFilesystemPath("", "a"),
      joinFilesystemPath("/srv", "a"),
      joinFilesystemPath("/srv/", "a"),
      joinFilesystemPath("C:\\srv", "a", "\\"),
    ],
    "joined"
  ).toEqual(["a", "/srv/a", "/srv/a", "C:\\srv\\a"]);
  expect(
    [
      lastPathSegment("/srv/repo/"),
      lastPathSegment("repo"),
      lastPathSegment("/"),
      lastPathSegment("C:\\x\\y", "\\"),
    ],
    "last segment"
  ).toEqual(["repo", "repo", "/", "y"]);
  expect(
    [
      isFilesystemPathWithin("/srv", "/srv"),
      isFilesystemPathWithin("/srv", "/srv/a"),
      isFilesystemPathWithin("/srv/", "/srv/a"),
      isFilesystemPathWithin("/srv", "/srvx"),
      isFilesystemPathWithin("C:\\srv", "C:\\srv\\a", "\\"),
    ],
    "within"
  ).toEqual([true, true, true, false, true]);
  expect(
    [
      normalizeStoragePath("./docs/a/"),
      normalizeStoragePath("docs//"),
      normalizeStoragePath("cafe\u0301"),
    ],
    "storage paths"
  ).toEqual(["docs/a", "docs", "café"]);
  expect(
    [
      normalizePosixPath("a/./b//c/"),
      normalizePosixPath("/a/./b"),
      normalizePosixPath("."),
      resolvePosixPath("b/c", "/work"),
      resolvePosixPath("/etc/x", "/work"),
      resolvePosixPath(".", "/work/"),
      resolvePosixPath("a"),
    ],
    "POSIX paths"
  ).toEqual(["a/b/c", "/a/b", "", "/work/b/c", "/etc/x", "/work", "/a"]);
  expect(
    [
      () => normalizePosixPath("a/../b"),
      () => normalizePosixPath("a\\b"),
      () => normalizePosixPath("a\0b"),
      () => resolvePosixPath(""),
      () => resolvePosixPath("a", "work"),
    ].map(refusal),
    "refused POSIX paths"
  ).toEqual([
    "TypeError: path must not contain parent traversal",
    "TypeError: path must be a portable POSIX path",
    "TypeError: path must be a portable POSIX path",
    "TypeError: path must not be empty",
    "TypeError: working directory must be absolute",
  ]);
});

it("addresses resources under a scheme and reads back only addresses it would make", () => {
  const app = resourcePaths("app");
  const ids = [
    "a1b2-c3",
    "release.family",
    "UPPER",
    "bad/id",
    "under_score",
    "space id",
    "雪",
    "id-looks-encoded",
    `migration-${"a".repeat(64)}_legacy`,
  ];

  const addressed = ids.map((id) => {
    const url = app.format({
      id,
      path: "assets/hello world.js",
      resource: "artifact",
    });
    return { back: app.parse(url), url };
  });
  expect(
    addressed.map(({ back }) => back),
    "round trip"
  ).toEqual(
    ids.map((id) => ({
      id,
      path: "assets/hello world.js",
      resource: "artifact",
    }))
  );
  expect(addressed[0]?.url, "direct id").toBe(
    "app://a1b2-c3.artifact/assets/hello%20world.js"
  );
  expect(
    addressed.every(({ url }) =>
      new URL(url).hostname.split(".").every((label) => label.length <= 63)
    ),
    "hostname labels"
  ).toBe(true);
  expect(
    app.format({ id: "UPPER", resource: "artifact" }),
    "encoded id"
  ).toMatch(ENCODED_ARTIFACT);
  expect(app.create({ id: "a1", resource: "release" }), "URL").toEqual(
    new URL("app://a1.release/")
  );
  expect(app.parse(new URL("app://a1.release/")), "parse a URL").toEqual({
    id: "a1",
    path: "",
    resource: "release",
  });
  expect(
    formatResourceUrl({ id: "a1", resource: "artifact", scheme: "web+app" }),
    "free functions"
  ).toBe("web+app://a1.artifact/");
  expect(parseResourcePath("/a/b%20c"), "path").toBe("a/b c");

  const unparsed = [
    "not a url",
    "https://a1.artifact/index.html",
    "app://artifact/without-an-id",
    "app://a1./index.html",
    "app://a1.9bad/index.html",
    "app://bad_id.artifact/",
    "app://id-zz.artifact/",
    "app://id-ff.artifact/",
    "app://user@a1.artifact/index.html",
    "app://u:p@a1.artifact/index.html",
    "app://a1.artifact:8080/index.html",
    "app://a1.artifact/index.html?release=other",
    "app://a1.artifact/index.html#top",
    "app://a1.artifact/%2e%2e%2fsecret",
    "app://a1.artifact/%2fetc%2fpasswd",
    "app://a1.artifact/a/%5c../secret",
    "app://a1.artifact/a//b",
    "app://a1.artifact/%E0%A4%A",
    "app://a1.artifact/a/%00",
  ];
  expect(
    unparsed.filter((value) => parseResourceUrl("app", value) !== null),
    "refused addresses"
  ).toEqual([]);
  expect(parseResourcePath("relative"), "relative path").toBeNull();

  expect(
    [
      () => resourcePaths("APP"),
      () => createResourceUrl({ id: "a1", resource: "artifact", scheme: "" }),
      () =>
        createResourceUrl({ id: "a1", resource: "artifact", scheme: "1app" }),
      () => app.create({ id: "a1", resource: "Artifact" }),
      () => app.create({ id: "", resource: "artifact" }),
      () => app.create({ id: "a1", path: "/root", resource: "artifact" }),
      () => app.create({ id: "a1", path: "dir/", resource: "artifact" }),
      () => app.create({ id: "a1", path: "../secret", resource: "artifact" }),
      () => app.create({ id: "a1", path: "a/../../s", resource: "artifact" }),
      () => app.create({ id: "a1", path: "a\\..\\s", resource: "artifact" }),
      () => app.create({ id: "\ud800", resource: "artifact" }),
    ].map(refusal),
    "refused locations"
  ).toEqual([
    'ResourceUriError: [resource-uri] scheme "APP" must be a lower-case URI scheme',
    'ResourceUriError: [resource-uri] scheme "" must be a lower-case URI scheme',
    'ResourceUriError: [resource-uri] scheme "1app" must be a lower-case URI scheme',
    'ResourceUriError: [resource-uri] resource "Artifact" must be a lower-case identifier',
    "ResourceUriError: [resource-uri] id must not be empty",
    "ResourceUriError: [resource-uri] path must be relative and name a resource",
    "ResourceUriError: [resource-uri] path must be relative and name a resource",
    'ResourceUriError: [resource-uri] path "../secret" contains an unsafe segment',
    'ResourceUriError: [resource-uri] path "a/../../s" contains an unsafe segment',
    'ResourceUriError: [resource-uri] path "a\\\\..\\\\s" contains an unsafe segment',
    'ResourceUriError: [resource-uri] id "\\ud800" is not a canonical URL hostname identity',
  ]);
  expect(
    refusal(() => app.create({ id: "", resource: "x" })),
    "class"
  ).toMatch(new ResourceUriError("x").name);
});
