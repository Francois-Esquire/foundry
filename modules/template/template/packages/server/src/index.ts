import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createProgramGateway,
  MODULE_THEME_PATH,
  relayModuleTheme,
} from "@foundry/module-sdk";
import { db } from "@module/database";
import { buildSchema } from "drizzle-graphql";
import {
  NoSchemaIntrospectionCustomRule,
  specifiedRules,
  validate,
} from "graphql";
import type { Plugin } from "graphql-yoga";
import { createYoga } from "graphql-yoga";
import { serveApplication } from "./serve-application";

const appRoot = resolve(
  process.env.FOUNDRY_MODULE_APP_PATH ??
    fileURLToPath(new URL("../../app/dist", import.meta.url)),
);
// Bracket lookup: bun build inlines dot-access NODE_ENV at bundle time, which
// would freeze the built Program in development mode.
const developmentAppOrigin =
  // biome-ignore lint/complexity/useLiteralKeys: bun build inlines dot-access NODE_ENV at bundle time
  process.env["NODE_ENV"] === "production"
    ? undefined
    : `http://127.0.0.1:${process.env.VITE_PORT ?? "5173"}`;

const port = Number(process.env.PORT ?? 3000);
const productionPlugins =
  // biome-ignore lint/complexity/useLiteralKeys: bun build inlines dot-access NODE_ENV at bundle time
  process.env["NODE_ENV"] === "production"
    ? [
        {
          onValidate({ params, setResult }) {
            const errors = validate(params.schema, params.documentAST, [
              ...specifiedRules,
              NoSchemaIntrospectionCustomRule,
            ]);
            if (errors.length > 0) {
              setResult(errors);
            }
          },
        } satisfies Plugin,
      ]
    : [];
const yoga = createYoga({
  schema: buildSchema(db).schema,
  graphqlEndpoint: "/_module/graphql",
  graphiql: false,
  landingPage: false,
  plugins: productionPlugins,
});

// The host connects to the Gateway socket; the Module SDK owns its protocol.
const gateway = createProgramGateway();

Bun.serve({
  port,
  async fetch(request, server) {
    const url = new URL(request.url);
    if (
      url.pathname === "/_foundry/module-gateway" &&
      server.upgrade(request)
    ) {
      return;
    }
    if (url.pathname === "/_foundry/health") {
      return Response.json({ status: "ready" });
    }
    if (url.pathname.startsWith("/_foundry/")) {
      return new Response("Not found", { status: 404 });
    }
    // The host theme for this app's views. Select works.system.theme under the
    // alias "theme" in foundry.module.json; until Access approves it the relay
    // answers with an error and views keep their CSS appearance.
    if (url.pathname === MODULE_THEME_PATH) {
      server.timeout(request, 0);
      return relayModuleTheme(gateway, request);
    }
    if (url.pathname.startsWith("/_module/")) {
      return yoga.fetch(request);
    }
    return serveApplication(request, { appRoot, developmentAppOrigin });
  },
  websocket: gateway.websocket,
});
