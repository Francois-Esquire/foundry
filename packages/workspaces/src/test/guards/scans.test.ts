import { symlink } from "node:fs/promises";
import { join } from "node:path";
import type { StorageReader } from "@foundry/core/storage";
import {
  scanDirectory,
  type WorkspaceFileSystem,
  WorkspaceSourceUnavailableError,
} from "@foundry/workspaces";
import { nodeFileSystem } from "@foundry/workspaces/node";
import { describe, expect, it } from "vitest";
import { makeRoot } from "../helpers/disk";
import { digestOf } from "../helpers/host";

const DECOMPOSED = `cafe${String.fromCodePoint(0x03_01)}.md`;
const COMPOSED = DECOMPOSED.normalize("NFC");

describe("directory scans", () => {
  it("catalogs special entries without opening them and keeps a symlink target verbatim", async () => {
    const opened: string[] = [];
    const filesystem: StorageReader = {
      lstat: () => Promise.resolve({ type: "directory" }),
      readDirectory: () =>
        Promise.resolve([
          { name: "socket", type: "socket" },
          { name: "device", type: "device" },
          { name: "pipe", type: "pipe" },
          { name: "link", type: "symlink" },
          { name: "unsupported", type: "unknown" },
        ]),
      readFile: (path) => {
        opened.push(path);
        return Promise.reject(new Error("special entries are never opened"));
      },
      readLink: () => Promise.resolve("../missing\n"),
      realpath: (path) => Promise.resolve(path),
      separator: "/",
    };

    expect(await scanDirectory(filesystem, "/root")).toEqual([
      { name: "device", path: "device", type: "device" },
      { name: "link", path: "link", target: "../missing\n", type: "symlink" },
      { name: "pipe", path: "pipe", type: "pipe" },
      { name: "socket", path: "socket", type: "socket" },
    ]);
    expect(opened).toEqual([]);
  });

  it("never reads through a file or directory symlink", async () => {
    const root = await makeRoot({ "README.md": "hi" });
    const outside = await makeRoot({ "secret.txt": "classified" });
    await symlink(outside, join(root, "escape"), "dir");
    await symlink(join(outside, "secret.txt"), join(root, "leak.txt"));
    const read: string[] = [];
    const watching: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readFile(path) {
        read.push(path);
        return nodeFileSystem.readFile(path);
      },
    };

    expect(
      (await scanDirectory(watching, root)).map((facts) => [
        facts.path,
        facts.type,
      ])
    ).toEqual([
      ["README.md", "file"],
      ["escape", "symlink"],
      ["leak.txt", "symlink"],
    ]);
    expect(read).toEqual([join(root, "README.md")]);
  });

  it("stats only the root and takes each digest from the one read of its bytes", async () => {
    const root = await makeRoot({ "README.md": "hello", "src/app.ts": "1" });
    const statted: string[] = [];
    const watching: WorkspaceFileSystem = {
      ...nodeFileSystem,
      lstat(path) {
        statted.push(path);
        return nodeFileSystem.lstat(path);
      },
    };

    const [readme] = await scanDirectory(watching, root);

    expect(readme).toMatchObject({ bytes: 5, digest: await digestOf("hello") });
    expect(statted).toEqual([root]);
  });

  it("refuses a listing whose names normalize onto one path", async () => {
    const colliding: StorageReader = {
      lstat: () => Promise.resolve({ type: "directory" }),
      readDirectory: () =>
        Promise.resolve([
          { name: COMPOSED, type: "file" },
          { name: DECOMPOSED, type: "file" },
        ]),
      readFile: () => Promise.resolve(new TextEncoder().encode("x")),
      readLink: () => Promise.reject(new Error("not a link")),
      realpath: (path) => Promise.resolve(path),
      separator: "/",
    };

    await expect(scanDirectory(colliding, "/root")).rejects.toBeInstanceOf(
      WorkspaceSourceUnavailableError
    );
  });

  it("sorts candidates by code unit so a directory and its dotted sibling interleave", async () => {
    const root = await makeRoot({
      "a/a.txt": "4",
      "a/z.txt": "3",
      "src.md": "2",
      "src/app.ts": "1",
    });

    expect(
      (await scanDirectory(nodeFileSystem, root)).map((facts) => facts.path)
    ).toEqual(["a", "a/a.txt", "a/z.txt", "src", "src.md", "src/app.ts"]);
  });
});
