import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path, { join } from "node:path";
import { artifactIdSchema } from "@foundry/artifacts";
import { digestJson } from "@foundry/lib/digest";
import {
  admitModuleSource,
  applyModuleSourceChanges,
  auditModuleBuildWorkspace,
  captureModuleWorkspaceSource,
  defineModule,
  defineModuleVersion,
  isDerivedBuildPath,
  isModuleBuildOutputPath,
  isStrictModuleManifest,
  MODULE_MIME,
  type ModuleBuildWorkspace,
  type ModuleManifest,
  ModuleManifestValidationError,
  ModuleSettingsError,
  type ModuleSettingsHostPolicy,
  type ModuleSettingValues,
  ModuleSourceAdmissionError,
  moduleIdSchema,
  moduleSettingRequests,
  moduleSourceAdmissionProblem,
  moduleSourceChanges,
  PORTABLE_SCHEMA_DIALECT,
  parseModuleManifest,
  parseModuleManifestSourceText,
  parseModuleSettingValues,
  parseModuleVersionContent,
  parsePortableSchema,
  requireModuleSettings,
  resolveModuleSettings,
  validateModuleManifestBuild,
  validateModuleSourceProposal,
  withModuleSettingDefaults,
} from "@foundry/modules";
import { captureModuleWorkspaceSource as captureNodeSource } from "@foundry/modules/node";
import { describe, expect, it } from "vitest";
import { STRICT_MANIFEST, VALID_MANIFEST } from "./helpers/module-fixture";
import { packagedFixture, withTempDirectory } from "./helpers/source-fixtures";

type Thrown = string | (new (message: string) => Error);

const GIB = 1024 * 1024 * 1024;

const encoder = new TextEncoder();

describe("Module manifests, settings, and workspace capture", () => {
  it("parses Manifest source into one canonical value and refuses what it cannot run", async () => {
    const legacy = {
      capabilities: [
        {
          alias: "weather",
          capability: "host.network.fetch",
          reason: "Loads forecasts",
          required: false,
          version: 1,
        },
        {
          alias: "account",
          capability: "host.account.read",
          reason: "Reads the profile",
          required: true,
          version: 2,
        },
      ],
      compatibility: { gateway: "1", runtime: "bun@1" },
      data: { protocol: "drizzle-sqlite@1" },
      format: "foundry.module/1",
      program: { entry: "outputs/program/index.js" },
      views: { home: { path: "/" }, settings: { path: "/settings" } },
    } as const;
    const parsed = parseModuleManifest(legacy);
    expect(
      parsed.capabilities.map((request) => request.alias),
      "legacy canonical order"
    ).toEqual(["account", "weather"]);
    expect(isStrictModuleManifest(parsed), "legacy format").toBe(false);
    expect(Object.keys(parsed.views), "legacy View order").toEqual([
      "home",
      "settings",
    ]);
    expect(
      await digestJson(
        parseModuleManifest({
          ...legacy,
          capabilities: [...legacy.capabilities].reverse(),
        })
      ),
      "legacy digest-stable"
    ).toBe(await digestJson(parsed));
    expect(
      parseModuleManifestSourceText(JSON.stringify(legacy)),
      "source text"
    ).toEqual(parsed);

    const strict = parseModuleManifest(STRICT_MANIFEST);
    expect(strict, "strict").toMatchObject({
      format: "foundry.module-manifest/1",
      persistence: { files: "installation" },
      resources: { cpus: 1, memoryBytes: 268_435_456 },
    });
    expect(isStrictModuleManifest(strict), "strict").toBe(true);
    expect(Object.isFrozen(strict), "strict frozen").toBe(true);
    expect(parseModuleManifest(strict), "strict reparse").toEqual(strict);
    const reordered = parseModuleManifest({
      ...STRICT_MANIFEST,
      editors: [
        {
          ...STRICT_MANIFEST.editors[0],
          mimeTypes: ["text/markdown", "text/plain"],
        },
      ],
      network: {
        ...STRICT_MANIFEST.network,
        destinations: [
          { host: "cdn.example.com" },
          { host: "API.example.com", ports: [443] },
        ],
      },
    });
    expect(
      isStrictModuleManifest(reordered) && reordered.network?.destinations,
      "network destinations normalized"
    ).toEqual([
      { host: "api.example.com", ports: [443] },
      { host: "cdn.example.com" },
    ]);
    expect(
      validateModuleManifestBuild({
        capabilities: [
          { capability: "host.account.read", version: 2 },
          { capability: "host.network.fetch", version: 1 },
        ],
        manifest: legacy,
        paths: ["outputs/program/index.js"],
      }),
      "build validation"
    ).toMatchObject({ program: legacy.program });
    expect(
      validateModuleManifestBuild({
        capabilities: [],
        manifest: STRICT_MANIFEST,
        paths: ["outputs/program/server.js"],
      }),
      "strict build validation"
    ).toEqual(strict);

    const strictRefusals: [string, object, string][] = [
      [
        "top-level $schema",
        { $schema: "./foundry.module.schema.json" },
        'Unrecognized key: "$schema"',
      ],
      [
        "data without persistence",
        {
          data: { protocol: "drizzle-sqlite@1" },
          persistence: { files: "none" },
        },
        'data requires persistence.files "installation"',
      ],
      [
        "data with no persistence",
        { data: { protocol: "drizzle-sqlite@1" }, persistence: undefined },
        'data requires persistence.files "installation"',
      ],
      [
        "editor for undeclared View",
        {
          editors: [{ mimeTypes: ["text/plain"], mode: "read", view: "nope" }],
        },
        'editor View "nope" is not declared in views',
      ],
      [
        "two editors for one View",
        {
          editors: [
            { mimeTypes: ["text/plain"], mode: "read", view: "edit" },
            { mimeTypes: ["text/markdown"], mode: "write", view: "edit" },
          ],
        },
        'editor View "edit" is declared more than once',
      ],
      [
        "repeated editor MIME type",
        {
          editors: [
            {
              mimeTypes: ["text/plain", "text/plain"],
              mode: "read",
              view: "edit",
            },
          ],
        },
        "editor MIME types must be unique",
      ],
      [
        "editor mode",
        {
          editors: [{ mimeTypes: ["text/plain"], mode: "admin", view: "edit" }],
        },
        "editors.0.mode",
      ],
      [
        "capability under two aliases",
        {
          capabilities: [
            {
              alias: "paris",
              capability: "host.weather.read",
              constraints: { city: "Paris" },
              reason: "Paris",
              version: 1,
            },
            {
              alias: "rome",
              capability: "host.weather.read",
              constraints: { city: "Rome" },
              reason: "Rome",
              version: 2,
            },
          ],
        },
        'capability "host.weather.read" is requested more than once',
      ],
      [
        "repeated network destination",
        {
          network: {
            destinations: [
              { host: "api.example.com" },
              { host: "api.example.com" },
            ],
            reason: "x",
          },
        },
        'network destination "api.example.com" is duplicated',
      ],
      [
        "network address",
        { network: { destinations: [{ host: "10.0.0.1" }], reason: "x" } },
        "must be a DNS host name",
      ],
      [
        "non-positive resource",
        { resources: { memoryBytes: 0 } },
        "resources.memoryBytes",
      ],
      [
        "unknown setting",
        { settings: { "theme.color": { default: 1 } } },
        "theme.color is not a Module setting",
      ],
      [
        "network setting",
        { settings: { network: { default: 1 } } },
        "network is authority, not a setting",
      ],
      [
        "Artifact access setting",
        { settings: { "artifacts.access": { default: 1 } } },
        "artifacts.access is authority, not a setting",
      ],
      [
        "idle policy setting",
        { settings: { "sandbox.idlePolicy": { default: 1 } } },
        "sandbox.idlePolicy is a host sandbox policy",
      ],
      [
        "resource setting",
        { settings: { "resources.memoryBytes": { minimum: 1 } } },
        "declare resources.memoryBytes in resources, not settings",
      ],
      [
        "fractional count",
        { settings: { "authoring.maxSteps": { default: 1.5 } } },
        "authoring.maxSteps must be a positive integer",
      ],
      [
        "default below minimum",
        { settings: { "explorer.pageSize": { default: 10, minimum: 20 } } },
        "explorer.pageSize default must not be below its minimum",
      ],
      [
        "empty setting request",
        { settings: { "explorer.pageSize": {} } },
        "explorer.pageSize must declare a default or a minimum",
      ],
      [
        "unknown format",
        { format: "foundry.module/2" },
        'unsupported format "foundry.module/2"; this reader supports foundry.module/1 and foundry.module-manifest/1',
      ],
    ];
    for (const [stage, change, message] of strictRefusals) {
      expect(
        () => parseModuleManifest({ ...STRICT_MANIFEST, ...change }),
        stage
      ).toThrow(message);
    }
    const legacyRefusals: [string, () => unknown, Thrown][] = [
      [
        "not an object",
        () => parseModuleManifest([]),
        "unsupported format null",
      ],
      [
        "not JSON",
        () => parseModuleManifestSourceText("not JSON"),
        ModuleManifestValidationError,
      ],
      [
        "View route",
        () =>
          parseModuleManifest({
            ...legacy,
            views: { broken: { path: "/settings//account" } },
          }),
        "absolute route",
      ],
      [
        "legacy persistence",
        () =>
          parseModuleManifest({ ...legacy, persistence: { files: "none" } }),
        "persistence",
      ],
      [
        "app kind",
        () => parseModuleManifest({ ...VALID_MANIFEST, kind: "app" }),
        ModuleManifestValidationError,
      ],
      [
        "agent kind",
        () => parseModuleManifest({ ...VALID_MANIFEST, kind: "agent" }),
        ModuleManifestValidationError,
      ],
      [
        "QuickJS runtime",
        () =>
          parseModuleManifest({
            ...VALID_MANIFEST,
            compatibility: { gateway: "1", runtime: "quickjs@1" },
          }),
        ModuleManifestValidationError,
      ],
      [
        "multiple Programs",
        () =>
          parseModuleManifest({
            ...VALID_MANIFEST,
            programs: [VALID_MANIFEST.program, VALID_MANIFEST.program],
          }),
        ModuleManifestValidationError,
      ],
      [
        "unnamespaced capability",
        () =>
          parseModuleManifest({
            ...legacy,
            capabilities: [
              { ...legacy.capabilities[0], capability: "weather" },
            ],
          }),
        ModuleManifestValidationError,
      ],
      [
        "escaped path",
        () =>
          parseModuleManifest({
            ...VALID_MANIFEST,
            program: { entry: "outputs/../secret.js" },
          }),
        ModuleManifestValidationError,
      ],
      [
        "unknown schema dialect",
        () =>
          parsePortableSchema({
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
          }),
        ModuleManifestValidationError,
      ],
      [
        "arbitrary schema JSON",
        () =>
          parsePortableSchema({ $schema: PORTABLE_SCHEMA_DIALECT, oneOf: [] }),
        ModuleManifestValidationError,
      ],
      [
        "schema properties without object",
        () =>
          parsePortableSchema({
            $schema: PORTABLE_SCHEMA_DIALECT,
            properties: {},
          }),
        ModuleManifestValidationError,
      ],
      [
        "unavailable capability",
        () =>
          validateModuleManifestBuild({
            capabilities: [{ capability: "host.account.read", version: 2 }],
            manifest: legacy,
            paths: ["outputs/program/index.js"],
          }),
        "selects unavailable capability",
      ],
      [
        "build entry absent",
        () =>
          validateModuleManifestBuild({
            capabilities: [],
            manifest: legacy,
            paths: [],
          }),
        "absent from the Content tree",
      ],
    ];
    expect(
      parsePortableSchema({
        $schema: PORTABLE_SCHEMA_DIALECT,
        type: "object",
      }),
      "portable schema"
    ).toEqual({ $schema: PORTABLE_SCHEMA_DIALECT, type: "object" });
    for (const [stage, attempt, error] of legacyRefusals) {
      expect(attempt, stage).toThrow(error);
    }
  });

  it("binds a Manifest to one frozen Content and refuses mismatched identity", async () => {
    const { artifact, content } = await packagedFixture({ tag: "1.2.3" });
    const module = defineModule({
      artifact,
      id: moduleIdSchema.parse("bound"),
    });
    const foreign = defineModule({
      artifact: { id: artifactIdSchema.parse("elsewhere"), type: MODULE_MIME },
      id: moduleIdSchema.parse("foreign"),
    });
    expect(
      defineModuleVersion({
        artifact,
        content,
        manifest: VALID_MANIFEST,
        module,
      }),
      "bound"
    ).toMatchObject({
      contentId: content.id,
      digest: content.digest,
      tag: "1.2.3",
    });
    expect(
      parseModuleVersionContent({
        manifest: VALID_MANIFEST,
        tag: "1.2.3",
        tree: content.tree,
      }),
      "parsed Content"
    ).toEqual(parseModuleManifest(VALID_MANIFEST));
    const refusals: [
      string,
      Partial<Parameters<typeof defineModuleVersion>[0]>,
      Thrown,
    ][] = [
      [
        "generating Content",
        { content: { ...content, state: "generating" } },
        "a Module version must be frozen",
      ],
      [
        "failed Content",
        { content: { ...content, state: "failed" } },
        "a Module version must be frozen",
      ],
      [
        "ready Content",
        { content: { ...content, state: "ready" } },
        "a Module version must be frozen",
      ],
      [
        "Content of another Artifact",
        {
          content: {
            ...content,
            artifactId: artifactIdSchema.parse("another"),
          },
        },
        ModuleManifestValidationError,
      ],
      ["foreign Module", { module: foreign }, ModuleManifestValidationError],
      [
        "non-SemVer tag",
        { content: { ...content, tag: "not-semver" } },
        ModuleManifestValidationError,
      ],
      [
        "no tag",
        { content: { ...content, tag: null } },
        ModuleManifestValidationError,
      ],
      [
        "entry absent",
        {
          manifest: {
            ...VALID_MANIFEST,
            program: { entry: "outputs/program/missing.js" },
          },
        },
        ModuleManifestValidationError,
      ],
    ];
    for (const [stage, change, error] of refusals) {
      expect(
        () =>
          defineModuleVersion({
            artifact,
            content,
            manifest: VALID_MANIFEST,
            module,
            ...change,
          }),
        stage
      ).toThrow(error);
    }
  });

  it("resolves settings from host defaults, Manifest requests and user values", () => {
    const strict = (change: object) =>
      parseModuleManifest({ ...STRICT_MANIFEST, ...change });
    const effective = (
      manifest: ModuleManifest | null,
      policy?: ModuleSettingsHostPolicy,
      user?: ModuleSettingValues
    ) =>
      requireModuleSettings({
        ...(policy === undefined ? {} : { policy }),
        requests: moduleSettingRequests(manifest),
        ...(user === undefined ? {} : { user }),
      });
    const problems = (
      manifest: ModuleManifest | null,
      user?: ModuleSettingValues
    ) => {
      const resolution = resolveModuleSettings({
        requests: moduleSettingRequests(manifest),
        ...(user === undefined ? {} : { user }),
      });
      return resolution.ok ? [] : resolution.problems.map((p) => p.message);
    };
    for (const manifest of [null, parseModuleManifest(VALID_MANIFEST)]) {
      expect(effective(manifest), "host defaults").toMatchObject({
        "authoring.deadline": 600_000,
        "authoring.maxSteps": 20,
        "authoring.source.maxBytes": 16_777_216,
        "queues.authoring.concurrency": 1,
        "queues.workflows.concurrency": 1,
        "resources.cpus": 1,
        "resources.memoryBytes": 2 * GIB,
        "sandbox.idlePolicy": "keep-on",
      });
    }
    expect(effective(strict({})), "Manifest defaults").toMatchObject({
      "authoring.maxSteps": 10,
      "queues.workflows.concurrency": 2,
    });
    expect(
      effective(strict({}), undefined, {
        "authoring.maxSteps": 15,
        "queues.workflows.concurrency": 4,
      }),
      "user values"
    ).toMatchObject({
      "authoring.maxSteps": 15,
      "queues.workflows.concurrency": 4,
    });
    const minimums = strict({
      resources: { cpus: 2, memoryBytes: 256 * 1024 * 1024 },
      settings: { "explorer.pageSize": { minimum: 50 } },
    });
    expect(
      effective(
        minimums,
        withModuleSettingDefaults({ "resources.memoryBytes": GIB / 8 })
      ),
      "minimums raise host defaults"
    ).toMatchObject({
      "explorer.pageSize": 100,
      "resources.cpus": 2,
      "resources.memoryBytes": 256 * 1024 * 1024,
    });
    expect(
      effective(minimums)["resources.memoryBytes"],
      "resources are minimums over the default policy"
    ).toBe(2 * GIB);
    const unmeetable = strict({ resources: { memoryBytes: 4 * GIB } });
    expect(problems(unmeetable), "unmeetable minimum").toEqual([
      `The Module requires resources.memoryBytes of at least ${4 * GIB} bytes; this host allows at most ${2 * GIB}`,
    ]);
    expect(() => effective(unmeetable), "unmeetable minimum").toThrow(
      ModuleSettingsError
    );
    expect(
      problems(strict({ resources: { cpus: 2 } }), { "resources.cpus": 1 }),
      "user below minimum"
    ).toEqual([
      "resources.cpus is set to 1 CPUs; the Module requires at least 2",
    ]);
    expect(
      problems(null, { "queues.authoring.concurrency": 2 }),
      "user above ceiling"
    ).toEqual([
      "queues.authoring.concurrency is set to 2 runs; this host allows at most 1",
    ]);

    expect(
      Object.keys(
        parseModuleSettingValues({
          "authoring.maxSteps": 5,
          "resources.cpus": 1.5,
        })
      ),
      "valid values ordered"
    ).toEqual(["authoring.maxSteps", "resources.cpus"]);
    const values: [string, unknown, Thrown][] = [
      ["network", 1, "network is authority, not a setting"],
      ["host.operations", 1, "host.operations is authority, not a setting"],
      ["artifacts.access", 1, "artifacts.access is authority, not a setting"],
      ["sandbox.idlePolicy", 1, "sandbox.idlePolicy is a host sandbox policy"],
      ["theme", 1, "theme is not a Module setting"],
      ["authoring.maxSteps", 0, "must be a positive integer"],
      ["authoring.maxSteps", "5", "must be a positive integer"],
      ["resources.memoryBytes", 3 * GIB, "this host allows at most"],
    ];
    for (const [key, value, message] of values) {
      expect(
        () => parseModuleSettingValues({ [key]: value }),
        `${key} = ${String(value)}`
      ).toThrow(message);
    }
    expect(() => parseModuleSettingValues([]), "not an object").toThrow(
      ModuleSettingsError
    );
  });

  it("admits editor proposals and audits a build workspace against saved source", async () => {
    const snapshot = {
      "foundry.module.json": JSON.stringify(VALID_MANIFEST),
      "src/a.ts": "a",
      "src/b.ts": "b",
    };
    const proposed = {
      "foundry.module.json": snapshot["foundry.module.json"],
      "src/a.ts": "a2",
      "src/c.ts": "c",
    };
    const changes = moduleSourceChanges(snapshot, proposed);
    expect(changes, "proposal").toEqual({
      "src/a.ts": "a2",
      "src/b.ts": null,
      "src/c.ts": "c",
    });
    expect(applyModuleSourceChanges(snapshot, changes), "applied").toEqual(
      proposed
    );
    expect(moduleSourceChanges(snapshot, snapshot), "no change").toEqual({});
    expect(
      () => validateModuleSourceProposal(snapshot, changes),
      "admitted"
    ).not.toThrow();
    const small = {
      maxBytes: 1_000_000,
      maxFileCodeUnits: 5,
      maxFiles: 10,
      maxPathCharacters: 100,
    };
    const refusals: [string, () => void, Thrown][] = [
      [
        "escaping path",
        () => validateModuleSourceProposal(snapshot, { "../escape.ts": "x" }),
        ModuleSourceAdmissionError,
      ],
      [
        "file too long",
        () =>
          validateModuleSourceProposal(
            snapshot,
            { "src/big.ts": "x".repeat(10) },
            small
          ),
        "UTF-16 code units",
      ],
      [
        "Manifest removed",
        () =>
          validateModuleSourceProposal(snapshot, {
            "foundry.module.json": null,
          }),
        "The proposal removes foundry.module.json.",
      ],
      [
        "Manifest broken",
        () =>
          validateModuleSourceProposal(snapshot, {
            "foundry.module.json": "{",
          }),
        "foundry.module.json is not a valid Manifest",
      ],
      [
        "admission",
        () => admitModuleSource({ "../up": "" }),
        ModuleSourceAdmissionError,
      ],
    ];
    for (const [stage, attempt, error] of refusals) {
      expect(attempt, stage).toThrow(error);
    }
    const limits = {
      maxBytes: 12,
      maxFileCodeUnits: 6,
      maxFiles: 3,
      maxPathCharacters: 8,
    };
    expect(
      moduleSourceAdmissionProblem({ a: "", b: "", c: "", d: "" }, limits),
      "file count"
    ).toBe("Source has 4 files; the limit is 3.");
    expect(
      moduleSourceAdmissionProblem({ abcdefghi: "" }, limits),
      "path length"
    ).toContain("longer than 8 characters");
    for (const bad of ["/abs", "../up", "a//b", "a\\b"]) {
      expect(
        moduleSourceAdmissionProblem({ [bad]: "" }, limits),
        bad
      ).toContain("portable relative path");
    }

    const root = "/workspace";
    const workspace = (
      text: string,
      extra?: { readonly path: string; readonly type: string }
    ): ModuleBuildWorkspace => ({
      list: () =>
        Promise.resolve([
          { path: `${root}/app.ts`, type: "file" },
          ...(extra ? [extra] : []),
        ]),
      readFile: () => Promise.resolve(encoder.encode(text)),
    });
    const audit = (
      files: ModuleBuildWorkspace,
      signal = new AbortController().signal
    ) => auditModuleBuildWorkspace(files, { "app.ts": "saved" }, signal, root);
    for (const derived of [
      "node_modules",
      "packages/app/generated",
      "packages/app/dist",
      "packages/server/.turbo",
      "bun.lock",
    ]) {
      await expect(
        audit(workspace("saved", { path: `${root}/${derived}`, type: "file" })),
        derived
      ).resolves.toBe(undefined);
    }
    await expect(audit(workspace("changed")), "changed bytes").rejects.toThrow(
      "changed saved source"
    );
    await expect(
      audit(workspace("saved", { path: `${root}/added.ts`, type: "file" })),
      "undeclared source"
    ).rejects.toThrow("undeclared source");
    await expect(
      audit(workspace("saved", { path: `${root}/linked`, type: "symlink" })),
      "symlink"
    ).rejects.toThrow("undeclared source");
    await expect(
      audit(workspace("saved"), AbortSignal.abort()),
      "cancelled"
    ).rejects.toThrow();
    const paths: [string, boolean, boolean][] = [
      ["node_modules/x/index.js", true, false],
      ["packages/app/dist/index.js", true, true],
      ["packages/app/generated", true, false],
      ["packages/app/src/index.ts", false, false],
      ["packages/app/dist", true, false],
      ["packages/app/dist/../../x", true, false],
      [".env", false, false],
    ];
    for (const [candidate, derived, output] of paths) {
      expect(
        [isDerivedBuildPath(candidate), isModuleBuildOutputPath(candidate)],
        candidate
      ).toEqual([derived, output]);
    }
  });

  it("captures workspace source through an injected filesystem with POSIX paths", async () => {
    const files = new Map([
      ["C:\\workspace\\bun.lock", "lock"],
      ["C:\\workspace\\src\\index.ts", "authored"],
      ["C:\\workspace\\bad.ts", "\uFFFF"],
    ]);
    const filesystem = (withBad: boolean) => ({
      readDirectory: (directory: string) =>
        Promise.resolve(
          directory === "C:\\workspace"
            ? [
                { name: "bun.lock", type: "file" as const },
                { name: "src", type: "directory" as const },
                { name: "node_modules", type: "directory" as const },
                ...(withBad ? [{ name: "bad.ts", type: "file" as const }] : []),
              ]
            : [{ name: "index.ts", type: "file" as const }]
        ),
      readFile: (file: string) =>
        file.endsWith("bad.ts")
          ? Promise.resolve(new Uint8Array([0xff]))
          : Promise.resolve(encoder.encode(files.get(file) ?? "")),
      separator: "\\" as const,
    });
    expect(
      await captureModuleWorkspaceSource(filesystem(false), "C:\\workspace"),
      "captured"
    ).toEqual({ "bun.lock": "lock", "src/index.ts": "authored" });
    await expect(
      captureModuleWorkspaceSource(filesystem(true), "C:\\workspace"),
      "non-UTF-8"
    ).rejects.toThrow("is not UTF-8");
  });

  it("captures Node workspace source from a real directory, excluding secrets and generated data", async () => {
    await withTempDirectory(async (root) => {
      const files = {
        ".aws/token": "credentials",
        ".env": "secret",
        ".npmrc": "token",
        "bun.lock": "lock",
        "data.sqlite-wal": "database",
        "node_modules/pkg/index.js": "dependency",
        "packages/app/dist/index.js": "output",
        "packages/module-sdk/dist/index.js": "sdk",
        "packages/server/generated/schema.ts": "generated",
        "src/index.ts": "source",
      };
      for (const [file, text] of Object.entries(files)) {
        await mkdir(path.dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }
      expect(await captureNodeSource(root), "captured").toEqual({
        "bun.lock": "lock",
        "packages/module-sdk/dist/index.js": "sdk",
        "src/index.ts": "source",
      });
      await symlink(join(root, "src/index.ts"), join(root, "link.ts"));
      await expect(captureNodeSource(root), "symlink").rejects.toThrow(
        "unsupported symlink"
      );
      await rm(join(root, "link.ts"));
      await writeFile(join(root, "src/index.ts"), new Uint8Array([0xff]));
      await expect(captureNodeSource(root), "non-UTF-8").rejects.toThrow(
        "is not UTF-8"
      );
    });
  });
});
