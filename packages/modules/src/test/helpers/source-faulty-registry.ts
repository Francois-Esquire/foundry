import type { Modules, ModuleUnit } from "@foundry/modules";

type Commands = Pick<
  Modules,
  "getModule" | "registerModule" | "retainManifest"
>;

export function faultySourceRegistry(
  registry: Modules,
  faults: (commands: Commands) => Partial<Commands>
): ModuleUnit<keyof Commands> {
  const over = (target: Commands & Pick<Modules, "authorization">) => {
    const commands: Commands = {
      getModule: (moduleId) => target.getModule(moduleId),
      registerModule: (input) => target.registerModule(input),
      retainManifest: (input) => target.retainManifest(input),
    };
    return {
      ...commands,
      ...faults(commands),
      authorization: target.authorization,
    };
  };
  return {
    ...over(registry),
    transaction: (work) =>
      registry.transaction((inner, effects) => work(over(inner), effects)),
  };
}
