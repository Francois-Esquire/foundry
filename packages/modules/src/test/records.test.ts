import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  defineModule,
  defineModuleVersion,
  installationIdSchema,
  moduleIdSchema,
} from "../domain";
import {
  MODULE_HOST_PRINCIPAL,
  moduleCapabilityScope,
  moduleInstallationPrincipal,
} from "../grants";
import { parseModuleManifest } from "../manifest";
import { Modules } from "../modules";
import {
  installationGrantSchema,
  installationSchema,
  moduleSchema,
  retainedManifestSchema,
  storedInstallationSchema,
  storedManifestSchema,
} from "../records";
import { moduleFixture, VALID_MANIFEST } from "./helpers/module-fixture";

function exactly<Shape extends z.ZodRawShape>(
  schema: z.ZodReadonly<z.ZodObject<Shape>>
) {
  return z.strictObject(schema.unwrap().shape);
}

async function storedRecords() {
  const { artifact, content } = await moduleFixture();
  const module = defineModule({
    artifact,
    id: moduleIdSchema.parse("module-1"),
  });
  const version = defineModuleVersion({
    artifact,
    content,
    manifest: VALID_MANIFEST,
    module,
  });
  const store = new Modules();
  await store.registerModule({ module });
  await store.retainManifest({
    contentId: content.id,
    manifest: parseModuleManifest(VALID_MANIFEST),
    module,
  });
  const created = await store.createInstallation({
    id: installationIdSchema.parse("installation-1"),
    now: Date.parse("2026-08-08T00:00:00.000Z"),
    version,
  });
  await store.authorization.grant({
    holder: {
      kind: "exact",
      principal: moduleInstallationPrincipal(created.id),
    },
    requestedBy: MODULE_HOST_PRINCIPAL,
    scope: moduleCapabilityScope({
      capability: "host.files.read",
      constraintsDigest: "digest-files",
      version: 1,
    }),
  });
  const started = await store.beginInstallationTransition({
    expectedGeneration: created.generation,
    installationId: created.id,
    now: Date.parse("2026-08-08T00:02:00.000Z"),
    status: "starting",
  });
  await store.setInstallationContainerId({
    containerId: "container-1",
    expectedGeneration: started.generation,
    installationId: created.id,
    now: Date.parse("2026-08-08T00:03:00.000Z"),
  });
  const context = await store.getGatewayContext(created.id);
  return {
    context,
    module,
    modules: await store.listModules(),
    retained: await store.listRetainedManifests(),
    store,
  };
}

describe("Module record schemas", () => {
  it("describe every field of the records a Modules returns", async () => {
    const { context, modules, retained } = await storedRecords();

    expect(modules.items).toHaveLength(1);
    for (const module of modules.items) {
      expect(exactly(moduleSchema).parse(module)).toEqual(module);
    }
    expect(retained).toHaveLength(1);
    for (const record of retained) {
      expect(exactly(retainedManifestSchema).parse(record)).toEqual(record);
    }
    expect(context?.installation.containerId).toBe("container-1");
    expect(exactly(installationSchema).parse(context?.installation)).toEqual(
      context?.installation
    );
    expect(context?.grants).toHaveLength(1);
    for (const grant of context?.grants ?? []) {
      expect(exactly(installationGrantSchema).parse(grant)).toEqual(grant);
    }
    expect(
      exactly(storedInstallationSchema).parse({
        installation: context?.installation,
      })
    ).toEqual({ installation: context?.installation });
  });

  it("keep the owning Module with a retained manifest", async () => {
    const { module, retained } = await storedRecords();
    const [record] = retained;
    const stored = { ...record, moduleId: module.id };

    expect(exactly(storedManifestSchema).parse(stored)).toEqual(stored);
    expect(storedManifestSchema.safeParse(record).success).toBe(false);
  });

  it("refuse values outside the persisted shape", () => {
    const installation = {
      containerId: "",
      contentId: "content-1",
      createdAt: new Date(),
      generation: -1,
      holder: "",
      id: "installation-1",
      leaseExpiresAt: "2026-08-08T00:00:00.000Z",
      moduleId: "module-1",
      runtimeInstanceId: "",
      startAttempts: 0.5,
      status: "running",
      updatedAt: "2026-08-08T00:00:00.000Z",
    };

    const result = installationSchema.safeParse(installation);

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toEqual(
      expect.arrayContaining([
        "containerId",
        "generation",
        "holder",
        "leaseExpiresAt",
        "runtimeInstanceId",
        "startAttempts",
        "status",
        "updatedAt",
      ])
    );
  });
});
