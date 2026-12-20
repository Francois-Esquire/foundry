import { fileURLToPath } from "node:url";
import mdx from "@astrojs/mdx";
import react from "@astrojs/react";
import { assetsIn } from "@foundry/assets/node";
import { publicAssets } from "@foundry/assets/node/vite";
import { wgslVitePlugin } from "@vgpu/wgsl/loader-vite";
import { defineConfig } from "astro/config";
import { noNodeBuiltins } from "./no-node-builtins";

export default defineConfig({
  integrations: [
    mdx(),
    react(),
    {
      hooks: {
        "astro:config:setup": ({ command, config, updateConfig }) => {
          updateConfig({
            vite: {
              cacheDir: fileURLToPath(
                new URL(`vite/${command}/`, config.cacheDir)
              ),
            },
          });
        },
      },
      name: "isolated-vite-cache",
    },
  ],
  markdown: { syntaxHighlight: false },
  output: "static",
  redirects: {
    "/blog/": "/field-notes/",
    "/blog/teaching-a-kite-to-fly/": "/field-notes/the-herd/",
    "/blog/the-ranch/": "/field-notes/the-ranch/",
    "/field-notes/a-whistle-it-already-knows/": "/field-notes/the-whistle/",
    "/field-notes/eager-to-help/": "/field-notes/judgment/",
    "/field-notes/how-many-kites-can-you-fly/": "/field-notes/the-herd/",
    "/field-notes/somebody-still-has-to-say-yes/": "/field-notes/the-gate/",
    "/field-notes/teaching-a-kite-to-fly/": "/field-notes/the-herd/",
    "/field-notes/the-dinner-bell/": "/field-notes/the-bell/",
    "/field-notes/the-gate-was-open/": "/field-notes/fences/",
    "/field-notes/the-same-mistake-twice/": "/field-notes/a-second-opinion/",
    "/field-notes/the-software-you-never-ship/": "/field-notes/chores/",
    "/field-notes/the-things-that-happen-twice/": "/field-notes/the-gate/",
    "/field-notes/the-well-runs-dry/": "/field-notes/the-trough/",
    "/field-notes/what-did-you-mean-by-probably/": "/field-notes/judgment/",
    "/field-notes/while-you-were-sleeping/": "/field-notes/the-bell/",
    "/ranch/": "/field-notes/the-ranch/",
  },
  site: "https://foundry.sh",
  trailingSlash: "always",
  vite: {
    plugins: [
      publicAssets({
        ...assetsIn("brand"),
        "fonts/OFL.txt": "fonts/inter/OFL.txt",
      }),
      wgslVitePlugin(),
      {
        ...noNodeBuiltins(),
        applyToEnvironment: ({ name }) => name === "client",
      },
    ],
    worker: {
      format: "es",
      plugins: () => [noNodeBuiltins()],
    },
  },
});
