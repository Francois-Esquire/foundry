import { resolve } from "node:path";
import { createServer } from "vite";
import { HELP, parseArguments } from "../src/host/cli";
import { type ScanProgressEvent, scan } from "../src/host/scan";
import { DEFAULT_PORT } from "../src/host/serve";
import { startServer } from "../src/host/server";
import { workspaceState } from "../src/host/state";

const argv = process.argv.slice(2);
const packageMode = argv.includes("--package");
const args = parseArguments(
  argv.filter((arg) => arg !== "--package"),
  resolve(import.meta.dirname, packageMode ? ".." : "../../..")
);
if (args.command === "help") {
  process.stdout.write(
    `Spyglass development server: scans, then serves with hot reload. Defaults to Foundry; --package defaults to Spyglass itself. Pass a path to analyze another workspace or standalone package.\n\n${HELP}`
  );
} else if (args.command === "open") {
  await scan(args.path, {
    onProgress: args.quiet
      ? undefined
      : (event: ScanProgressEvent) => {
          process.stderr.write(
            `${event.phase}${event.detail ? `: ${event.detail}` : ""}\n`
          );
        },
    state: args.state,
  });
  const files = startServer({
    output: (await workspaceState(args.path, args.state)).output,
    port: 0,
  });
  try {
    const server = await createServer({
      configFile: resolve(import.meta.dirname, "../vite.config.ts"),
      server: {
        host: "127.0.0.1",
        open: !args.noOpen,
        port: args.port ?? DEFAULT_PORT,
        proxy: { "/data": files.url.href },
        strictPort: true,
      },
    });
    await server.listen();
    server.printUrls();
    const stop = async () => {
      files.stop(true);
      await server.close();
      process.exit(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    files.stop(true);
    throw error;
  }
} else {
  throw new Error(
    "Pass a workspace or package path to dev, not a CLI command. Prefix command-like directory names with ./."
  );
}
