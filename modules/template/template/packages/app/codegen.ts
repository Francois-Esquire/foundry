import type { CodegenConfig } from "@graphql-codegen/cli";

const config: CodegenConfig = {
  schema: "../server/generated/schema.graphql",
  documents: ["src/**/*.{ts,tsx,graphql}"],
  generates: {
    "generated/client/": { preset: "client", plugins: [] },
  },
};

export default config;
