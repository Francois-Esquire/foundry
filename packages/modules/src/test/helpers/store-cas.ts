import type {
  Module,
  StoredInstallation,
  StoredManifest,
} from "@foundry/modules";
import { ModuleStoreConflictError } from "@foundry/modules";
import type { ModuleStore } from "@foundry/modules/store";
import { expect, test } from "vitest";
import type { InstallationFields } from "../../records";

function expectOptionalTotal(
  actual: number | undefined,
  expected: number
): void {
  if (actual !== undefined) {
    expect(actual).toBe(expected);
  }
}

export function describeModuleStoreCasAndManifestPaging(input: {
  readonly installation: (
    id: string,
    owner: Module,
    overrides?: { readonly installation?: Partial<InstallationFields> }
  ) => StoredInstallation;
  readonly manifest: (
    content: string,
    owner: Module,
    extra?: Readonly<Record<string, unknown>>
  ) => StoredManifest;
  readonly module: (id: string, artifact?: string) => Module;
  readonly preconditions: boolean;
  readonly store: (scope?: string) => Promise<ModuleStore>;
}): void {
  test("listManifestsPage paginates retained manifests deterministically by contentId", async () => {
    const target = await input.store();
    if (target.listManifestsPage === undefined) {
      return;
    }
    const alpha = input.module("alpha");
    const beta = input.module("beta");
    await target.commit({
      putManifests: [
        input.manifest("c-3", alpha),
        input.manifest("c-1", beta),
        input.manifest("c-2", alpha),
      ],
      putModules: [alpha, beta],
    });
    const page1 = await target.listManifestsPage({ limit: 2 });
    expect(page1.items.map((item) => item.contentId)).toEqual(["c-1", "c-2"]);
    expect(page1.nextCursor).toBe("c-2");
    expectOptionalTotal(page1.total, 3);
    const page2 = await target.listManifestsPage({
      cursor: page1.nextCursor,
      limit: 2,
    });
    expect(page2.items.map((item) => item.contentId)).toEqual(["c-3"]);
    expect(page2.nextCursor).toBeUndefined();
    expectOptionalTotal(page2.total, 3);
    const byModule = await target.listManifestsPage({
      limit: 1,
      moduleId: alpha.id,
    });
    expect(byModule.items.map((item) => item.contentId)).toEqual(["c-2"]);
    expect(byModule.nextCursor).toBe("c-2");
    expectOptionalTotal(byModule.total, 2);
    await expect(
      target.listManifestsPage({ cursor: "c-1", moduleId: alpha.id })
    ).rejects.toThrow(RangeError);
    await expect(target.listManifestsPage({ limit: 0 })).rejects.toThrow(
      RangeError
    );
  });

  test.runIf(input.preconditions)(
    "enforces commit preconditions atomically without partial writes",
    async () => {
      const target = await input.store();
      const owner = input.module("cas");
      const leaseAt = Date.parse("2026-11-28T01:00:00.000Z");
      const initial = input.installation("inst", owner, {
        installation: {
          enabled: true,
          generation: 1,
          holder: "replica-a",
          leaseExpiresAt: leaseAt,
          status: "starting",
        },
      });
      await target.commit({
        preconditions: {
          installationGenerations: { [initial.installation.id]: null },
          moduleArtifactIds: { [owner.id]: null },
        },
        putInstallations: [initial],
        putModules: [owner],
      });
      const updated = input.installation("inst", owner, {
        installation: {
          enabled: true,
          generation: 2,
          holder: "replica-b",
          leaseExpiresAt: Date.parse("2026-11-28T02:00:00.000Z"),
          status: "starting",
        },
      });
      await expect(
        target.commit({
          preconditions: {
            installationGenerations: { [initial.installation.id]: 0 },
          },
          putInstallations: [updated],
        })
      ).rejects.toBeInstanceOf(ModuleStoreConflictError);
      await expect(
        target.commit({
          preconditions: {
            installationLeases: {
              [initial.installation.id]: {
                generation: 1,
                holder: "wrong-holder",
                leaseExpiresAt: leaseAt,
              },
            },
          },
          putInstallations: [updated],
        })
      ).rejects.toBeInstanceOf(ModuleStoreConflictError);
      expect(
        (await target.getInstallation(initial.installation.id))?.installation
          .generation
      ).toBe(1);
      await target.commit({
        preconditions: {
          installationLeases: {
            [initial.installation.id]: {
              generation: 1,
              holder: "replica-a",
              leaseExpiresAt: leaseAt,
            },
          },
          moduleArtifactIds: { [owner.id]: owner.artifactId },
        },
        putInstallations: [updated],
      });
      expect(
        (await target.getInstallation(initial.installation.id))?.installation
      ).toMatchObject({ generation: 2, holder: "replica-b" });
    }
  );
}
