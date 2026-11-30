import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { onTestFinished } from "vitest";
import {
  ConfigurationRequest,
  createProtocolConnection,
  type Diagnostic,
  ExitNotification,
  type ProtocolConnection,
  PublishDiagnosticsNotification,
  RegistrationRequest,
  ShutdownRequest,
  StreamMessageReader,
  StreamMessageWriter,
  UnregistrationRequest,
} from "vscode-languageserver/node";

const archive = resolve(import.meta.dirname, "../../../dist/prompts.vsix");

export function temporaryDirectory(files: Record<string, string> = {}): string {
  const directory = mkdtempSync(join(tmpdir(), "foundry-prompts-"));
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
  return directory;
}

export function installedServer(): string {
  const path = join(temporaryDirectory(), "server.cjs");
  writeFileSync(
    path,
    execFileSync("unzip", ["-p", archive, "extension/dist/server.cjs"])
  );
  return path;
}

export interface Editor {
  readonly connection: ProtocolConnection;
  published(uri: string): Promise<Diagnostic[]>;
  readonly publishedUris: ReadonlySet<string>;
}

export function launchServer(
  module: string,
  settings: (folder: string | undefined) => unknown
): Editor {
  const server = spawn("node", [module, "--stdio"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const connection = createProtocolConnection(
    new StreamMessageReader(server.stdout),
    new StreamMessageWriter(server.stdin)
  );
  const arrived = new Map<string, Diagnostic[][]>();
  const awaited = new Map<string, ((found: Diagnostic[]) => void)[]>();
  const publishedUris = new Set<string>();
  connection.onNotification(
    PublishDiagnosticsNotification.type,
    ({ diagnostics, uri }) => {
      publishedUris.add(uri);
      const waiting = awaited.get(uri)?.shift();
      if (waiting === undefined) {
        arrived.set(uri, [...(arrived.get(uri) ?? []), diagnostics]);
      } else {
        waiting(diagnostics);
      }
    }
  );
  connection.onRequest(ConfigurationRequest.type, ({ items }) =>
    items.map((item) => settings(item.scopeUri) ?? null)
  );
  connection.onRequest(RegistrationRequest.type, () => undefined);
  connection.onRequest(UnregistrationRequest.type, () => undefined);
  connection.listen();
  onTestFinished(async () => {
    await connection.sendRequest(ShutdownRequest.type);
    await connection.sendNotification(ExitNotification.type);
    await once(server, "exit");
    connection.dispose();
  });
  return {
    connection,
    published(uri) {
      const found = arrived.get(uri)?.shift();
      if (found !== undefined) {
        return Promise.resolve(found);
      }
      return new Promise((settle) => {
        awaited.set(uri, [...(awaited.get(uri) ?? []), settle]);
      });
    },
    publishedUris,
  };
}
