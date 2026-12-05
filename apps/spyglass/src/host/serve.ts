import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isMissingPath } from "@foundry/lib/node/atomic-file";
import { engines } from "../../package.json" with { type: "json" };
import { savedDataset } from "./dataset-files";
import { startServer } from "./server";

export const DEFAULT_PORT = 4173;
const HIGHEST_PORT = 65_535;

export interface ServeOptions {
  port?: number;
  state?: string;
}

export interface SpyglassServer {
  root: string;
  stop(): Promise<void>;
  url: URL;
}

const VIEWER = resolve(
  import.meta.dirname,
  import.meta.filename.endsWith(".ts") ? "../../dist/web" : "../web"
);

export async function serve(
  root: string,
  options: ServeOptions = {}
): Promise<SpyglassServer> {
  if (typeof globalThis.Bun === "undefined") {
    throw new Error(`Spyglass serve needs Bun (${engines.bun}).`);
  }
  const port = options.port ?? DEFAULT_PORT;
  checkPort(port);
  const viewer = await viewerRoot();
  const { workspace } = await savedDataset(root, options.state);
  const server = startServer({ output: workspace.output, port, viewer });
  return {
    root: workspace.root,
    stop: () => server.stop(true),
    url: server.url,
  };
}

export function checkPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > HIGHEST_PORT) {
    throw new Error("Port must be an integer between 0 and 65535.");
  }
}

export async function viewerRoot(): Promise<string> {
  try {
    if ((await stat(join(VIEWER, "index.html"))).isFile()) {
      return VIEWER;
    }
  } catch (error) {
    if (!isMissingPath(error)) {
      throw error;
    }
  }
  throw new Error(
    `The viewer's files are missing from ${VIEWER}. Reinstall the package, or build it first when running from source.`
  );
}
