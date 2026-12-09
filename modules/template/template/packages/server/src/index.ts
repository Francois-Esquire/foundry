import { resolve, sep } from "node:path";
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

async function serveApplication(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (developmentAppOrigin !== undefined) {
    // Assigned, not resolved: a path starting with "//" would otherwise
    // name another host.
    const target = new URL(developmentAppOrigin);
    target.pathname = url.pathname;
    target.search = url.search;
    try {
      return await fetch(target, {
        method: request.method,
        headers: request.headers,
        body:
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer(),
        redirect: "manual",
      });
    } catch {
      return new Response("Vite development server is not ready", {
        status: 503,
      });
    }
  }
  let relative: string;
  try {
    relative =
      decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const requested = resolve(appRoot, relative);
  if (requested !== appRoot && !requested.startsWith(`${appRoot}${sep}`)) {
    return new Response("Not found", { status: 404 });
  }
  const file = Bun.file(requested);
  if (await file.exists()) {
    return new Response(file);
  }
  if (relative.includes(".")) {
    return new Response("Not found", { status: 404 });
  }
  const fallback = Bun.file(resolve(appRoot, "index.html"));
  return (await fallback.exists())
    ? new Response(fallback)
    : new Response("Module application has not been built", { status: 503 });
}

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
    return serveApplication(request);
  },
  websocket: gateway.websocket,
});
