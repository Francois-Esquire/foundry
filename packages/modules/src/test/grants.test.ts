import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { digestJson } from "@foundry/lib/digest";
import {
  approvedNetworkDestinations,
  carriedGrants,
  createModuleAccess,
  createModuleManagement,
  createModuleProjects,
  ensureInstallation,
  installationIdSchema,
  isGranted,
  MODULE_CAPABILITY_ACTION,
  MODULE_HOST_PRINCIPAL,
  MODULE_SETTING_HOST_POLICY,
  ModuleCrossStoreError,
  ModuleStoreConflictError,
  Modules,
  moduleAccessRequests,
  moduleIdSchema,
  moduleInstallationPrincipal,
  NETWORK_GRANT,
  PORTABLE_SCHEMA_DIALECT,
  parseModuleManifest,
  preflightModuleActivation,
} from "@foundry/modules";
import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import type { ModuleStore } from "@foundry/modules/store";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { describe, expect, it } from "vitest";
import {
  moduleFixture,
  STRICT_MANIFEST,
  VALID_MANIFEST,
} from "./helpers/module-fixture";
import { libsqlDatabases } from "./helpers/sqlite";

const WEATHER = "host.weather.read";

const OBJECT = { $schema: PORTABLE_SCHEMA_DIALECT, type: "object" } as const;

const passThrough = { description: OBJECT, parse: (value: unknown) => value };

const weather: ModuleCapabilityProvider = {
  registration: {
    descriptor: {
      capability: WEATHER,
      documentation: "Reads the forecast.",
      input: OBJECT,
      output: OBJECT,
      version: 1,
    },
    input: passThrough,
    invoke: (input, context) =>
      Promise.resolve({
        allowed: context.constraints,
        city: (input as { city: string }).city,
        installation: context.principal.installationId,
      }),
    mode: "unary",
    output: passThrough,
  },
  resolveConstraints: ({ releaseConstraints }) =>
    Promise.resolve({
      constraintsDigest: `cities:${JSON.stringify(releaseConstraints)}`,
    }),
};

const catalog = createModuleCapabilityCatalog({
  generation: 1,
  registrations: [weather.registration],
});

function forecastManifest(cities: readonly string[], title = "Forecast") {
  return JSON.stringify({
    capabilities: [
      {
        alias: "weather",
        capability: WEATHER,
        constraints: { cities },
        reason: "Shows the forecast",
        required: true,
        version: 1,
      },
    ],
    compatibility: { gateway: "1", runtime: "bun@1" },
    format: "foundry.module-manifest/1",
    persistence: { files: "installation" },
    program: { entry: "outputs/packages/server/dist/index.js" },
    views: { home: { path: "/", title }, settings: { path: "/settings" } },
  });
}

const sqliteMemory = libsqlDatabases("memory");

async function forecast(options: { readonly store?: ModuleStore } = {}) {
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const registry = new Modules({
    artifactOfContent: async (contentId) =>
      (await artifacts.getContent(contentId))?.artifactId ?? null,
    ...(options.store === undefined ? {} : { store: options.store }),
  });
  const projects = createModuleProjects({ artifacts, store: registry });
  const moduleId = moduleIdSchema.parse("forecast");
  const project = await projects.create({
    id: moduleId,
    name: "Forecast",
    source: { "foundry.module.json": forecastManifest(["Oslo"]) },
  });
  async function publish(tag: string, cities: readonly string[]) {
    const saved = await projects.workspaceSource({ moduleId });
    const source = {
      ...saved.source,
      "foundry.module.json": forecastManifest(cities),
    };
    const expected = await projects.saveWorkspaceSource({
      expected: saved.binding,
      moduleId,
      source,
    });
    const published = await projects.publish({
      catalog,
      expected,
      moduleId,
      outputs: {
        "packages/server/dist/index.js": new TextEncoder().encode(tag),
      },
      source,
      tag,
    });
    return published.version;
  }
  const v1 = await publish("1.0.0", ["Oslo"]);
  const installation = await ensureInstallation({
    installationId: installationIdSchema.parse("forecast-installation"),
    now: 0,
    store: registry,
    version: v1,
  });
  const cancelled: string[] = [];
  const access = createModuleAccess({
    invocations: {
      revoke: ({ capability, installationId, reason }) => {
        cancelled.push(`${installationId} ${capability}: ${reason}`);
      },
    },
    providers: [weather],
    store: registry,
  });
  return {
    access,
    artifacts,
    cancelled,
    installation,
    project,
    publish,
    registry,
    v1,
  };
}

describe("Grants", () => {
  it("approves, replaces, revokes and carries over Grants, cancelling Invocations once a revoke commits", async () => {
    const { access, cancelled, installation, publish, registry, v1 } =
      await forecast();
    expect(
      await ensureInstallation({
        installationId: installation.id,
        now: 5,
        store: registry,
        version: v1,
      }),
      "ensured again"
    ).toEqual(installation);
    const grants = async () =>
      (await registry.getGatewayContext(installation.id))?.grants ?? [];
    const approved = await access.approve({
      capability: WEATHER,
      installation,
      version: v1,
    });
    expect(approved.request, "the request").toMatchObject({
      availability: "available",
      constraintsDigest: 'cities:{"cities":["Oslo"]}',
      kind: "capability",
      required: true,
    });
    await access.approve({ capability: WEATHER, installation, version: v1 });
    expect(await grants(), "a second approval replaces the first").toHaveLength(
      1
    );
    expect(
      await registry.authorization.listGrants({
        principal: moduleInstallationPrincipal(installation.id),
        state: "revoked",
      }),
      "the replaced Grant"
    ).toHaveLength(1);
    expect(cancelled, "replacing cancels nothing").toEqual([]);

    const same = await publish("1.1.0", ["Oslo"]);
    expect(
      (
        await access.carryOver({
          expectedGeneration: installation.generation,
          installationId: installation.id,
          requests: await access.requests({ installation, version: same }),
        })
      ).map((grant) => grant.capability),
      "an unchanged request keeps its Grant"
    ).toEqual([WEATHER]);
    for (const keep of [false, true]) {
      await expect(
        access.carryOver({
          expectedGeneration: installation.generation + 1,
          installationId: installation.id,
          requests: keep
            ? await access.requests({ installation, version: v1 })
            : [],
        }),
        `a stale carry-over keeping ${String(keep)}`
      ).rejects.toBeInstanceOf(ModuleStoreConflictError);
    }
    expect(await grants(), "still granted").toHaveLength(1);
    const wider = await publish("1.2.0", ["Oslo", "Rome"]);
    expect(
      await access.carryOver({
        expectedGeneration: installation.generation,
        installationId: installation.id,
        requests: await access.requests({ installation, version: wider }),
      }),
      "a widened request drops its Grant"
    ).toEqual([]);
    expect(cancelled, "the dropped Grant's Invocations cancelled").toEqual([
      `${installation.id} ${WEATHER}: The Grant was revoked`,
    ]);

    await access.approve({ capability: WEATHER, installation, version: v1 });
    expect(
      await access.revoke({
        capability: WEATHER,
        installationId: installation.id,
      }),
      "revoked"
    ).toMatchObject({ capability: WEATHER });
    expect(await grants(), "nothing granted").toEqual([]);
    expect(cancelled, "the revoked Grant's Invocations cancelled").toHaveLength(
      2
    );
  });

  it("refuses approvals and revocations a host should not make", async () => {
    const { access, installation, publish, registry, v1 } = await forecast();
    const unavailable = createModuleAccess({ providers: [], store: registry });
    const refusals: [string, () => Promise<unknown>, string][] = [
      [
        "an unrequested capability",
        () =>
          access.approve({
            capability: "host.other",
            installation,
            version: v1,
          }),
        "Version 1.0.0 does not request host.other",
      ],
      [
        "a capability the host cannot provide",
        () =>
          unavailable.approve({
            capability: WEATHER,
            installation,
            version: v1,
          }),
        `This host cannot provide ${WEATHER}, so it cannot be approved`,
      ],
      [
        "a Grant that is not held",
        () =>
          access.revoke({
            capability: WEATHER,
            installationId: installation.id,
          }),
        `${WEATHER} is not approved`,
      ],
      [
        "a missing Installation's revoke",
        () =>
          access.revoke({
            capability: WEATHER,
            installationId: installationIdSchema.parse("missing"),
          }),
        `${WEATHER} is not approved`,
      ],
      [
        "a missing Installation's carry-over",
        () =>
          access.carryOver({
            expectedGeneration: 0,
            installationId: installationIdSchema.parse("missing"),
            requests: [],
          }),
        "Installation missing is missing",
      ],
      [
        "a missing Installation's approval",
        () =>
          access.approve({
            capability: WEATHER,
            installation: {
              ...installation,
              id: installationIdSchema.parse("missing"),
            },
            version: v1,
          }),
        "The Installation changed while approving",
      ],
    ];
    for (const [name, command, message] of refusals) {
      await expect(command(), name).rejects.toThrow(message);
    }
    const next = await publish("1.1.0", ["Oslo"]);
    await registry.selectInstallationVersion({
      expectedGeneration: 0,
      installationId: installation.id,
      now: 1,
      version: next,
    });
    await expect(
      access.approve({ capability: WEATHER, installation, version: v1 }),
      "an approval read before a selection"
    ).rejects.toMatchObject({
      code: "access_denied",
      message:
        "The Installation changed while approving; review its requests again",
    });
    expect(
      (await registry.getGatewayContext(installation.id))?.grants,
      "nothing granted"
    ).toEqual([]);
    await expect(
      registry.transaction(async (bound) => {
        expect(
          () => createModuleAccess({ providers: [weather], store: bound }),
          "a transaction's registry"
        ).toThrow('durability "host"');
        throw new Error("rolled back");
      })
    ).rejects.toThrow("rolled back");
    const database = await sqliteMemory.open();
    await database
      .transaction(async (transaction) => {
        const hosted = new Modules({
          store: new SqliteModuleStore({ database: transaction, scope: "s" }),
        });
        expect(hosted.durability, "inside a host transaction").toBe("host");
        expect(
          () => createModuleAccess({ providers: [], store: hosted }),
          "a host transaction's registry"
        ).toThrow('durability "host"');
        throw new Error("host rolled back");
      })
      .catch(() => undefined);
  });

  it("lists what a version asks for and matches Grants by the provider's digest", async () => {
    const principal = {
      contentId: "content-1" as never,
      generation: 1,
      installationId: installationIdSchema.parse("forecast-installation"),
      moduleId: moduleIdSchema.parse("forecast"),
    };
    const fetch = (digest: string): ModuleCapabilityProvider => ({
      registration: {
        descriptor: {
          capability: "host.network.fetch",
          documentation: "Fetches.",
          input: OBJECT,
          output: OBJECT,
          version: 1,
        },
        input: passThrough,
        invoke: () => Promise.resolve({}),
        mode: "unary",
        output: passThrough,
      },
      resolveConstraints: () =>
        digest === "reject"
          ? Promise.reject(new Error("denied"))
          : Promise.resolve({ constraintsDigest: digest }),
    });
    const request = (required: boolean, constraints?: unknown) => ({
      alias: "weather",
      capability: "host.network.fetch",
      ...(constraints === undefined ? {} : { constraints }),
      reason: "Loads forecasts",
      required,
      version: 1,
    });
    const strict = (change: object = {}) => ({
      manifest: parseModuleManifest({
        ...STRICT_MANIFEST,
        capabilities: [request(true, { hosts: ["api.example.com"] })],
        ...change,
      }),
    });
    const { destinations } = STRICT_MANIFEST.network;
    const requests = await moduleAccessRequests({
      principal,
      providers: [fetch("policy:forecast")],
      version: strict(),
    });
    expect(requests, "capability and network requests").toMatchObject([
      {
        availability: "available",
        constraintsDigest: "policy:forecast",
        kind: "capability",
      },
      {
        availability: "available",
        capability: NETWORK_GRANT.capability,
        constraintsDigest: await digestJson(destinations),
        destinations,
        kind: "network",
        required: false,
      },
    ]);
    expect(
      (
        await moduleAccessRequests({
          principal,
          providers: [fetch(" ")],
          version: strict(),
        })
      )[0],
      "a blank digest is denied"
    ).toMatchObject({ availability: "denied", constraintsDigest: null });
    const held = requests.flatMap((item) =>
      item.constraintsDigest === null
        ? []
        : [
            {
              capability: item.capability,
              constraintsDigest: item.constraintsDigest,
              createdAt: 0,
              version: item.version,
            },
          ]
    );
    expect(carriedGrants(held, requests), "all carried").toEqual(held);
    const moved = await moduleAccessRequests({
      principal,
      providers: [],
      version: strict({
        capabilities: [{ ...request(true), version: 2 }],
        network: {
          destinations: [{ host: "other.example.com" }],
          reason: "Moved",
        },
      }),
    });
    expect(carriedGrants(held, moved), "none carried").toEqual([]);
    expect(
      isGranted(held, {
        capability: "host.network.fetch",
        constraintsDigest: null,
        version: 1,
      }),
      "an unresolved request is never granted"
    ).toBe(false);
    expect(
      await approvedNetworkDestinations({
        grants: held,
        manifest: strict().manifest,
      }),
      "approved destinations"
    ).toEqual(destinations);
    expect(
      await approvedNetworkDestinations({
        grants: [],
        manifest: strict().manifest,
      }),
      "unapproved destinations"
    ).toBeNull();
    expect(
      await approvedNetworkDestinations({
        grants: held,
        manifest: parseModuleManifest(VALID_MANIFEST),
      }),
      "a legacy manifest asks for no network"
    ).toBeNull();

    const GIB = 1024 * 1024 * 1024;
    const { authorization } = new Modules();
    await authorization.grant({
      holder: {
        kind: "exact",
        principal: moduleInstallationPrincipal(principal.installationId),
      },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        constraintsDigest: "policy",
        target: { kind: "exact", value: "host.network.fetch@1" },
      },
    });
    expect(
      await approvedNetworkDestinations({
        authorization,
        installationId: principal.installationId,
        manifest: strict().manifest,
      }),
      "destinations checked against authorization"
    ).toBeNull();
    const denying = new Modules().authorization;
    await denying.grant({
      holder: {
        kind: "exact",
        principal: moduleInstallationPrincipal(principal.installationId),
      },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        constraintsDigest: "policy",
        target: { kind: "exact", value: "host.network.fetch@1" },
      },
    });
    await denying.restrict({
      kind: "deny",
      reason: "Blocked by host policy",
      scope: {
        action: MODULE_CAPABILITY_ACTION,
        target: { kind: "exact", value: "host.network.fetch@1" },
      },
    });
    const legacy = (required: boolean, constraints?: unknown) => ({
      manifest: parseModuleManifest({
        ...VALID_MANIFEST,
        capabilities: [request(required, constraints)],
      }),
    });
    const grant = (constraintsDigest: string) => [
      {
        capability: "host.network.fetch",
        constraintsDigest,
        createdAt: 0,
        version: 1,
      },
    ];
    const cases: [
      string,
      Parameters<typeof preflightModuleActivation>[0],
      object,
    ][] = [
      [
        "granted by the resolved digest",
        {
          grants: grant("policy"),
          principal,
          providers: [fetch("policy")],
          version: legacy(true, { hosts: ["a"] }),
        },
        { additions: [], compatible: true, facts: [] },
      ],
      [
        "granted only by the raw digest",
        {
          grants: grant(await digestJson({ hosts: ["a"] })),
          principal,
          providers: [fetch("policy")],
          version: legacy(false, { hosts: ["a"] }),
        },
        {
          additions: [
            {
              alias: "weather",
              constraints: { hosts: ["a"] },
              required: false,
            },
          ],
          compatible: true,
          facts: [],
        },
      ],
      [
        "required and ungranted",
        {
          grants: [],
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        {
          additions: [{ alias: "weather", required: true }],
          compatible: false,
          facts: [
            {
              blocking: true,
              detail:
                "host.network.fetch@1 (weather) is required and not approved",
              kind: "ungranted-capability",
            },
          ],
        },
      ],
      [
        "optional and unknown",
        { grants: [], principal, providers: [], version: legacy(false) },
        {
          additions: [],
          compatible: true,
          facts: [
            {
              blocking: false,
              detail: "Host does not provide host.network.fetch@1",
              kind: "unknown-capability",
            },
          ],
        },
      ],
      [
        "optional and denied",
        {
          grants: [],
          principal,
          providers: [fetch("reject")],
          version: legacy(false),
        },
        {
          compatible: true,
          facts: [{ blocking: false, kind: "denied-capability" }],
        },
      ],
      [
        "required and unknown",
        { grants: [], principal, providers: [], version: legacy(true) },
        { additions: [], compatible: false },
      ],
      [
        "required and denied",
        {
          grants: [],
          principal,
          providers: [fetch("reject")],
          version: legacy(true),
        },
        { additions: [], compatible: false },
      ],
      [
        "granted through authorization",
        {
          authorization,
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        { additions: [], compatible: true, facts: [] },
      ],
      [
        "ungranted through authorization",
        {
          authorization: new Modules().authorization,
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        { compatible: false, facts: [{ kind: "ungranted-capability" }] },
      ],
      [
        "denied by a host restriction",
        {
          authorization: denying,
          principal,
          providers: [fetch("policy")],
          version: legacy(true),
        },
        {
          compatible: false,
          facts: [
            {
              blocking: true,
              detail:
                "Host denies host.network.fetch@1: Blocked by host policy",
              kind: "denied-capability",
            },
          ],
        },
      ],
      [
        "a hard storage limit",
        {
          grants: [],
          principal,
          providers: [],
          version: {
            manifest: parseModuleManifest({
              ...STRICT_MANIFEST,
              resources: { storageBytes: GIB },
            }),
          },
        },
        {
          compatible: false,
          facts: [
            {
              blocking: true,
              detail:
                "The Module requires a hard storage limit (resources.storageBytes), which this host's sandbox cannot enforce",
              kind: "unsupported-requirement",
            },
          ],
        },
      ],
      [
        "a hard storage limit the runtime enforces",
        {
          grants: [],
          principal,
          providers: [],
          runtime: { storageBytes: true },
          version: {
            manifest: parseModuleManifest({
              ...STRICT_MANIFEST,
              resources: { storageBytes: GIB },
            }),
          },
        },
        { compatible: true },
      ],
      [
        "memory above the host ceiling",
        {
          grants: [],
          principal,
          providers: [],
          version: {
            manifest: parseModuleManifest({
              ...STRICT_MANIFEST,
              resources: { memoryBytes: 8 * GIB },
            }),
          },
        },
        {
          compatible: false,
          facts: [
            {
              detail: expect.stringContaining("resources.memoryBytes"),
              kind: "unsupported-requirement",
            },
          ],
        },
      ],
      [
        "a user value below the Manifest minimum",
        {
          grants: [],
          principal,
          providers: [],
          settings: {
            policy: MODULE_SETTING_HOST_POLICY,
            user: { "resources.memoryBytes": 128 * 1024 * 1024 },
          },
          version: { manifest: parseModuleManifest(STRICT_MANIFEST) },
        },
        { compatible: false },
      ],
    ];
    for (const [name, input, expected] of cases) {
      expect(await preflightModuleActivation(input), name).toMatchObject(
        expected
      );
    }
  });
});

describe("Module management", () => {
  async function managed() {
    const host = await forecast();
    const deleted: string[] = [];
    const deletion: { fail: boolean } = { fail: false };
    const programs = {
      delete: ({ installationId }: { readonly installationId: string }) => {
        if (deletion.fail) {
          return Promise.reject(new Error("writers still live"));
        }
        deleted.push(installationId);
        return host.registry.deleteInstallation({
          expectedGeneration: 0,
          installationId: installationId as never,
        });
      },
      selectVersion: () => Promise.reject(new Error("unused")),
    };
    let sequence = 0;
    const management = createModuleManagement({
      artifacts: host.artifacts,
      createInstallationId: () => {
        sequence += 1;
        return installationIdSchema.parse(`installation-${sequence}`);
      },
      programs,
      store: host.registry,
    });
    return { ...host, deleted, deletion, management };
  }

  it("keeps views pinned to the selected version and refuses Content that is not a version", async () => {
    const { artifacts, installation, management, project, v1 } =
      await managed();
    const active = await artifacts.getContent(
      (await artifacts.get(project.artifactId))?.contentId as never
    );
    if (active === null) {
      throw new Error("The Module has no active Content");
    }
    const edited = await artifacts.revise({
      artifactId: project.artifactId,
      changes: {
        put: {
          "source/foundry.module.json": {
            bytes: forecastManifest(["Paris"], "Edited"),
          },
        },
      },
      contentId: active.id,
      expectedRevision: active.revision,
    });
    expect(
      await management.views({ installationId: installation.id }),
      "views of the selected version"
    ).toEqual([
      { id: "home", path: "/", title: "Forecast" },
      { id: "settings", path: "/settings" },
    ]);
    const foreign = await moduleFixture();
    const refusals: [string, () => Promise<unknown>, string][] = [
      [
        "another Artifact's Content",
        () =>
          management.createInstallation({
            contentId: foreign.content.id,
            moduleId: project.module.id,
          }),
        "ModuleStoreConflictError",
      ],
      [
        "mutable Content",
        () =>
          management.createInstallation({
            contentId: edited.id,
            moduleId: project.module.id,
          }),
        "ModuleManifestValidationError",
      ],
      [
        "a missing Installation's views",
        () =>
          management.views({
            installationId: installationIdSchema.parse("missing"),
          }),
        "ModuleStoreNotFoundError",
      ],
      [
        "a missing Module",
        () =>
          management.deleteModule({
            moduleId: moduleIdSchema.parse("missing"),
          }),
        "ModuleNotFoundError",
      ],
    ];
    for (const [name, command, error] of refusals) {
      await expect(command(), name).rejects.toMatchObject({ name: error });
    }
    expect(
      (await management.listInstallations()).items.map(
        (item) => item.contentId
      ),
      "only the first Installation"
    ).toEqual([v1.contentId]);
  });

  it("retires a Module after deleting every Installation, and completes on a retry after a failure", async () => {
    const { artifacts, deleted, deletion, management, project, registry, v1 } =
      await managed();
    for (let index = 0; index < 3; index += 1) {
      await management.createInstallation({
        contentId: v1.contentId,
        moduleId: project.module.id,
      });
    }
    deletion.fail = true;
    await expect(
      management.deleteModule({ moduleId: project.module.id }),
      "cleanup failing"
    ).rejects.toThrow("writers still live");
    expect(
      await registry.getModule(project.module.id),
      "still registered"
    ).toEqual(project.module);
    expect(
      (await artifacts.get(project.artifactId))?.status,
      "not archived"
    ).toBe("published");
    const before = await artifacts.get(project.artifactId);
    await expect(
      artifacts.transaction(async () => {
        await management.deleteModule({ moduleId: project.module.id });
      }),
      "inside a caller's Artifact transaction"
    ).rejects.toBeInstanceOf(ModuleCrossStoreError);
    expect(
      await artifacts.get(project.artifactId),
      "Artifact untouched"
    ).toEqual(before);
    deletion.fail = false;
    await management.deleteModule({ moduleId: project.module.id });
    expect(deleted.toSorted(), "every Installation deleted").toEqual([
      "forecast-installation",
      "installation-1",
      "installation-2",
      "installation-3",
    ]);
    expect(await registry.getModule(project.module.id), "retired").toBeNull();
    expect((await artifacts.get(project.artifactId))?.status, "archived").toBe(
      "archived"
    );
  });
});
