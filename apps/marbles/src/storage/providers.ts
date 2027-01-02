import { join } from "node:path";
import { z } from "zod";
import {
  identityKeyFrom,
  keptConfigurations,
  newIdentityKey,
  type ProviderStore,
  writtenTexts,
} from "~/lib/providers/store";
import { editJson, readStateJson } from "~/storage/state";

const configuration = z
  .object({
    revision: z.int().nonnegative(),
    scopes: z.record(z.string(), z.unknown()),
  })
  .default({ revision: 0, scopes: {} });
const key = z.string().optional();

function settings({ scopes, revision }: z.infer<typeof configuration>) {
  return keptConfigurations(
    new Map(
      Object.entries(scopes).map(([id, value]) => [id, JSON.stringify(value)])
    ),
    revision
  );
}

export function providerStoreAt(directory: string): ProviderStore {
  const path = join(directory, "provider-settings.json");
  const identity = join(directory, "identity.json");
  return {
    async identityKey(make) {
      const value = make
        ? await editJson(
            identity,
            key,
            (existing) => existing ?? newIdentityKey()
          )
        : await readStateJson(identity, key);
      return value === undefined ? undefined : identityKeyFrom(value);
    },
    async read() {
      return settings(await readStateJson(path, configuration));
    },
    async revision() {
      return (await readStateJson(path, configuration)).revision;
    },
    async update(workspace, edit) {
      return settings(
        await editJson(path, configuration, (current) => {
          const writes = writtenTexts(workspace, edit(settings(current)));
          if (!writes.size) {
            return current;
          }
          const scopes = {
            ...current.scopes,
            ...Object.fromEntries(
              Array.from(writes, ([scope, text]) => [scope, JSON.parse(text)])
            ),
          };
          return { revision: current.revision + 1, scopes };
        })
      );
    },
  };
}
