import { composeModuleStarter } from "@foundry/module-template";
import { buildModuleSdkPack } from "@foundry/modules/sdk";

export async function moduleStarter(
  id: string,
  name: string
): Promise<Readonly<Record<string, string>>> {
  return await composeModuleStarter({
    id: `module-${id}`,
    name,
    sdk: await buildModuleSdkPack(),
  });
}
