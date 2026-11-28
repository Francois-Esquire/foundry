import type { Modules, ModuleUnit } from "../../modules";

type Commands = Pick<
  Modules,
  "getModule" | "registerModule" | "retainManifest"
>;

export function faultyRegistry(
  registry: Modules,
  faults: (commands: Commands) => Partial<Commands>
): ModuleUnit<keyof Commands> {
  const over = (target: Commands & Pick<Modules, "authorization">) => {
    const commands: Commands = {
      getModule: (id) => target.getModule(id),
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
