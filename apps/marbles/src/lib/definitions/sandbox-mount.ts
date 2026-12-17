import type { SandboxMount } from "~/lib/definitions/types";

export function normalizeSandboxMount(mount: SandboxMount): SandboxMount {
  if (typeof mount === "object" && "root" in mount) {
    return { root: mount.root };
  }
  return mount;
}
