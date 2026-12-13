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
  output: "static",
  redirects: {
    "/blog/": "/field-notes/",
    "/blog/teaching-a-kite-to-fly/": "/field-notes/how-many-kites-can-you-fly/",
    "/blog/the-ranch/": "/field-notes/the-ranch/",
    "/field-notes/teaching-a-kite-to-fly/":
      "/field-notes/how-many-kites-can-you-fly/",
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
