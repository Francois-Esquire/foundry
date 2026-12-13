import path from "node:path";
import { publicAssets } from "@foundry/assets/node/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "electron-vite";

const src = path.join(import.meta.dirname, "src");
const electron = ["electron", "electron/main", "electron/common"];

export default defineConfig({
  main: {
    build: {
      externalizeDeps: false,
      outDir: "dist/main",
      rollupOptions: {
        external: [...electron, "microsandbox"],
        input: { index: path.join(src, "main/index.ts") },
        output: {
          chunkFileNames: "chunks/[name]-[hash].js",
          entryFileNames: "[name].js",
          format: "es",
        },
      },
    },
    resolve: { alias: { "~": src } },
  },
  preload: {
    build: {
      externalizeDeps: false,
      outDir: "dist/preload",
      rollupOptions: {
        external: electron,
        input: { index: path.join(src, "preload.ts") },
        output: {
          chunkFileNames: "chunks/[name]-[hash].cjs",
          entryFileNames: "[name].cjs",
          format: "cjs",
        },
      },
    },
    resolve: { alias: { "~": src } },
  },
  renderer: {
    base: "./",
    build: {
      outDir: "dist/renderer",
      rollupOptions: { input: path.join(import.meta.dirname, "index.html") },
    },
    plugins: [
      publicAssets({
        "fonts/ibm-plex/LICENSE.txt": "fonts/ibm-plex/LICENSE.txt",
        "fonts/ibm-plex/README.md": "fonts/ibm-plex/README.md",
        "fonts/inter/OFL.txt": "fonts/inter/OFL.txt",
      }),
      tailwindcss(),
    ],
    resolve: { alias: { "~": src } },
    root: ".",
  },
});
