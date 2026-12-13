import { readFile } from "node:fs/promises";
import { assetPath } from "@foundry/assets/node";
import type { Plugin } from "vite";
import type { AssetFiles } from "../index";

export function publicAssets(files: AssetFiles): Plugin {
  const paths = new Map(
    Object.entries(files).map(([name, asset]) => [`/${name}`, assetPath(asset)])
  );
  return {
    applyToEnvironment: ({ name }) => name === "client",
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        const file = paths.get(request.url?.split("?")[0] ?? "");
        if (file) {
          request.url = `/@fs/${file}`;
        }
        next();
      });
    },
    async generateBundle() {
      for (const [path, file] of paths) {
        this.addWatchFile(file);
        this.emitFile({
          fileName: path.slice(1),
          source: await readFile(file),
          type: "asset",
        });
      }
    },
    name: "foundry:public-assets",
  };
}
