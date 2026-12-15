import { defineConfig } from "@foundry.sh/marbles";

export default defineConfig({
  pools: {
    agents: 2,
    checks: 2,
    default: 4,
  },
});
