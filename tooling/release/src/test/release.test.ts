import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  discoverWorkspaces,
  packRelease,
  publicWorkspaces,
  type Workspace,
} from "../release";

function workspace(
  name: string,
  options: Partial<Workspace["manifest"]> = {}
): Workspace {
  return {
    directory: `packages/${name}`,
    manifest: {
      name,
      scripts: { "test:package": "bun test" },
      version: "0.1.0",
      ...options,
    },
  };
}

test("discovers manifest workspace patterns including future public packages", () => {
  const root = mkdtempSync(join(tmpdir(), "release-discovery-"));
  try {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        private: true,
        workspaces: ["apps/*", "packages/*", "tooling/*"],
      })
    );
    for (const directory of [
      "apps/marbles",
      "packages/future",
      "tooling/private",
    ]) {
      mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(
        join(root, directory, "package.json"),
        JSON.stringify(
          workspace(directory, { private: directory === "tooling/private" })
            .manifest
        )
      );
    }
    expect(
      publicWorkspaces(discoverWorkspaces(root)).map((pkg) => pkg.manifest.name)
    ).toEqual(["apps/marbles", "packages/future"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("public dependencies precede consumers and private packages are excluded", () => {
  const packages = publicWorkspaces([
    workspace("consumer", { dependencies: { library: "workspace:*" } }),
    workspace("private", { private: true }),
    workspace("library"),
  ]);
  expect(packages.map((pkg) => pkg.manifest.name)).toEqual([
    "library",
    "consumer",
  ]);
});

test("rejects private runtime dependencies in every dependency category", () => {
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const) {
    expect(() =>
      publicWorkspaces([
        workspace("consumer", { [field]: { secret: "workspace:*" } }),
        workspace("secret", { private: true }),
      ])
    ).toThrow("private package secret");
  }
});

test("rejects cycles, invalid versions, missing consumer checks, and no public packages", () => {
  expect(() =>
    publicWorkspaces([
      workspace("a", { dependencies: { b: "workspace:*" } }),
      workspace("b", { dependencies: { a: "workspace:*" } }),
    ])
  ).toThrow("Cyclic");
  expect(() =>
    publicWorkspaces([workspace("bad", { version: "01.2.3" })])
  ).toThrow("Invalid version");
  expect(() => publicWorkspaces([workspace("bad", { scripts: {} })])).toThrow(
    "test:package"
  );
  expect(() =>
    publicWorkspaces([workspace("private", { private: true })])
  ).toThrow("No non-private");
});

test("public apps can have independent versions and private development dependencies", () => {
  const packages = publicWorkspaces([
    workspace("marbles", {
      devDependencies: { library: "workspace:*" },
      version: "0.0.1",
    }),
    workspace("spyglass", { version: "0.3.0" }),
    workspace("library", { private: true }),
  ]);
  expect(
    packages.map(({ manifest }) => [manifest.name, manifest.version])
  ).toEqual([
    ["marbles", "0.0.1"],
    ["spyglass", "0.3.0"],
  ]);
});

test("packing refuses a tarball modified by its consumer check", () => {
  const root = mkdtempSync(join(tmpdir(), "release-artifact-"));
  const pkg = workspace("fixture", {
    scripts: {
      "test:package":
        'bun -e \'require("node:fs").appendFileSync(process.env.PACKAGE_TARBALL, "tampered")\'',
    },
  });
  try {
    mkdirSync(join(root, pkg.directory), { recursive: true });
    writeFileSync(
      join(root, pkg.directory, "package.json"),
      JSON.stringify(pkg.manifest)
    );
    expect(() => packRelease(root, [pkg])).toThrow(
      "Consumer check modified the tarball"
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 30_000);

test("group packing makes every archive available to consumers and records only selected packages", () => {
  const root = mkdtempSync(join(tmpdir(), "release-group-pack-"));
  const consumer =
    "bun -e 'const fs = require(\"node:fs\"); const archives = JSON.parse(process.env.PACKAGE_TARBALLS); if (Object.keys(archives).length !== 2 || !Object.values(archives).every((path) => fs.existsSync(path))) process.exit(1);'";
  const packages = [
    workspace("first", { scripts: { "test:package": consumer } }),
    workspace("second", { scripts: { "test:package": consumer } }),
  ];
  try {
    for (const pkg of packages) {
      mkdirSync(join(root, pkg.directory), { recursive: true });
      writeFileSync(
        join(root, pkg.directory, "package.json"),
        JSON.stringify(pkg.manifest)
      );
    }
    const digests = packRelease(root, packages);
    const artifacts = JSON.parse(
      readFileSync(join(root, ".cache/release/packages.json"), "utf8")
    );
    expect(artifacts).toMatchObject(
      packages.map(({ directory, manifest }, index) => ({
        archive: `packages/00${index}/${manifest.name}-0.1.0.tgz`,
        directory,
        name: manifest.name,
        sha256: digests[index],
        version: manifest.version,
        zip: `packages/00${index}/${manifest.name}-0.1.0.zip`,
      }))
    );
    expect(() => packRelease(root, packages)).toThrow("Remove .cache/release");
    rmSync(join(root, ".cache"), { recursive: true });
    const [, second] = packages;
    if (!second) {
      throw new Error("Missing fixture");
    }
    second.manifest.scripts = {
      "test:package":
        'bun -e \'require("node:fs").appendFileSync(JSON.parse(process.env.PACKAGE_TARBALLS).first, "tampered")\'',
    };
    writeFileSync(
      join(root, second.directory, "package.json"),
      JSON.stringify(second.manifest)
    );
    expect(() => packRelease(root, packages)).toThrow(
      "Consumer check modified the tarball or ZIP for first"
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 15_000);

test("packing refuses a dependency range that excludes a package released alongside it", () => {
  const root = mkdtempSync(join(tmpdir(), "release-ranges-"));
  const packages = [
    workspace("first", { scripts: { "test:package": "true" } }),
    workspace("second", {
      dependencies: { first: "0.0.9" },
      scripts: { "test:package": "true" },
    }),
  ];
  try {
    for (const pkg of packages) {
      mkdirSync(join(root, pkg.directory), { recursive: true });
      writeFileSync(
        join(root, pkg.directory, "package.json"),
        JSON.stringify(pkg.manifest)
      );
    }
    expect(() => packRelease(root, packages)).toThrow(
      "second requires first@0.0.9, not the released 0.1.0"
    );
    rmSync(join(root, ".cache"), { recursive: true });
    const [, second] = packages;
    if (!second) {
      throw new Error("Missing fixture");
    }
    second.manifest.dependencies = { first: "^0.1.0" };
    writeFileSync(
      join(root, second.directory, "package.json"),
      JSON.stringify(second.manifest)
    );
    expect(packRelease(root, packages)).toHaveLength(2);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 15_000);
