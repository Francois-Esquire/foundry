import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildModuleSdkPack, type ModuleSdkPack } from "@foundry/modules/sdk";
export interface GatewayClient {
  call(
    alias: string,
    input: unknown,
    options?: { signal?: AbortSignal }
  ): Promise<unknown>;
  observe(
    alias: string,
    input: unknown,
    options?: { signal?: AbortSignal }
  ): AsyncIterable<unknown>;
}

export interface ModuleTheme {
  readonly effective: "light" | "dark";
  readonly mode: "auto" | "light" | "dark";
  readonly revision: number;
}

interface ProgramSocket {
  close(code?: number, reason?: string): void;
  readonly readyState: number;
  send(data: string): unknown;
}

interface ProgramGateway {
  readonly client: GatewayClient | undefined;
  readonly websocket: {
    open(socket: ProgramSocket): void;
    message(socket: ProgramSocket, message: unknown): void;
    close(socket: ProgramSocket): void;
  };
}

export interface PackedModuleSdk {
  createGatewayClient(transport: unknown): GatewayClient;
  createProgramGateway(): ProgramGateway;
  createWebSocketGatewayTransport(socket: unknown): unknown;
  readonly GatewayFailure: new (code: string, message: string) => Error;
  isModuleTheme(value: unknown): boolean;
  readonly MODULE_THEME_ALIAS: string;
  readonly MODULE_THEME_PATH: string;
  relayModuleTheme(
    gateway: { readonly client: GatewayClient | undefined },
    request: Request,
    alias?: string
  ): Promise<Response>;
  watchModuleTheme(
    onTheme: (theme: ModuleTheme | null) => void,
    options?: { signal?: AbortSignal; url?: string; retryMs?: number }
  ): Promise<void>;
}

let loaded: Promise<PackedModuleSdk> | undefined;

export function importPackedModuleSdk(): Promise<PackedModuleSdk> {
  loaded ??= (async () => {
    const pack = await buildModuleSdkPack();
    const directory = await mkdtemp(path.join(tmpdir(), "module-sdk-pack-"));
    const file = path.join(directory, "index.mjs");
    await writeFile(file, packFile(pack, "dist/index.js"));
    try {
      return (await import(pathToFileURL(file).href)) as PackedModuleSdk;
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  })();
  return loaded;
}

export function packFile(pack: ModuleSdkPack, name: string): string {
  const content: string | undefined = pack.files[name];
  if (content === undefined) {
    throw new Error(`The Module SDK pack has no ${name}`);
  }
  return content;
}
