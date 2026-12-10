import { resolve, sep } from "node:path";

export interface ServeApplicationOptions {
  readonly appRoot: string;
  readonly developmentAppOrigin?: string;
}

export async function serveApplication(
  request: Request,
  options: ServeApplicationOptions,
): Promise<Response> {
  const url = new URL(request.url);
  if (options.developmentAppOrigin !== undefined) {
    // Assigned, not resolved: a path starting with "//" would otherwise
    // name another host.
    const target = new URL(options.developmentAppOrigin);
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
  const appRoot = resolve(options.appRoot);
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
