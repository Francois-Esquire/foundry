import { buildElectronPrograms } from "./helpers/electron-programs";

export async function setup(): Promise<void> {
  await buildElectronPrograms();
}
