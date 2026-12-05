import {
  handleAgentCancel,
  handleAgentRun,
  handleAiStream,
  relayAllowlisted,
} from "./handlers";
import {
  type ProgramGateway,
  relayObserve,
  singleSseError,
  watchInput,
} from "./sse";

export interface UpgradeServer {
  upgrade(request: Request): boolean;
}

export interface ModuleRelayOptions<TWebSocket = unknown> {
  readonly agentCancel?: string;
  readonly agentRun?: string;
  readonly agentStream?: string;
  readonly aiStream?: string;
  readonly artifacts?: {
    readonly calls?: readonly string[];
    readonly watch?: string;
  };
  readonly assets?: Readonly<
    Record<string, () => Response | Promise<Response>>
  >;
  readonly execution?: {
    readonly calls?: readonly string[];
    readonly watch?: string;
  };
  readonly extraRoutes?: Readonly<
    Record<string, (request: Request) => Response | Promise<Response>>
  >;
  readonly gateway: ProgramGateway<TWebSocket>;
  readonly theme?: string;
}

export interface ModuleRelay<TWebSocket = unknown> {
  readonly fetch: (
    request: Request,
    server?: UpgradeServer
  ) => Response | Promise<Response> | undefined;
  readonly websocket: TWebSocket;
}

type RouteHandler = (
  request: Request,
  params: URLSearchParams
) => Response | Promise<Response>;

function buildModuleRoutes<TWebSocket>(
  options: ModuleRelayOptions<TWebSocket>
): ReadonlyMap<string, RouteHandler> {
  const routes = new Map<string, RouteHandler>();
  const { gateway } = options;
  const artifactCalls = new Set(options.artifacts?.calls ?? []);
  const executionCalls = new Set(options.execution?.calls ?? []);

  if (artifactCalls.size > 0) {
    routes.set("POST /_module/artifacts", (request) =>
      relayAllowlisted(gateway, request, artifactCalls)
    );
  }
  if (options.artifacts?.watch) {
    const watchAlias = options.artifacts.watch;
    routes.set("GET /_module/artifacts/watch", (request, params) =>
      relayObserve(gateway, request, watchAlias, watchInput(params))
    );
  }
  if (options.aiStream) {
    const aiAlias = options.aiStream;
    routes.set("POST /_module/ai/stream", (request) =>
      handleAiStream(gateway, aiAlias, request)
    );
  }
  if (options.agentRun) {
    const runAlias = options.agentRun;
    routes.set("POST /_module/agents/run", (request) =>
      handleAgentRun(gateway, runAlias, request)
    );
  }
  if (options.agentStream) {
    const streamAlias = options.agentStream;
    routes.set("GET /_module/agents/stream", (request, params) => {
      const execution = params.get("execution") ?? "";
      return execution
        ? relayObserve(gateway, request, streamAlias, { execution })
        : singleSseError("invalid-input", "Missing execution query id");
    });
  }
  if (options.agentCancel) {
    const cancelAlias = options.agentCancel;
    routes.set("POST /_module/agents/cancel", (request) =>
      handleAgentCancel(gateway, cancelAlias, request)
    );
  }
  if (options.theme) {
    const themeAlias = options.theme;
    routes.set("GET /_module/theme", (request) =>
      relayObserve(gateway, request, themeAlias, {})
    );
  }
  if (executionCalls.size > 0) {
    routes.set("POST /_module/execution", (request) =>
      relayAllowlisted(gateway, request, executionCalls)
    );
  }
  if (options.execution?.watch) {
    const execWatchAlias = options.execution.watch;
    routes.set("GET /_module/execution/watch", (request, params) =>
      relayObserve(gateway, request, execWatchAlias, {
        execution: params.get("execution") ?? "",
      })
    );
  }
  return routes;
}

export function createModuleRelay<TWebSocket = unknown>(
  options: ModuleRelayOptions<TWebSocket>
): ModuleRelay<TWebSocket> {
  const routes = buildModuleRoutes(options);

  return {
    fetch(request, server) {
      const { pathname: path, searchParams: params } = new URL(request.url);
      if (path === "/_foundry/module-gateway") {
        return server?.upgrade(request)
          ? undefined
          : new Response("Upgrade required", { status: 426 });
      }
      if (path === "/_foundry/health") {
        return new Response("ok");
      }
      const route = routes.get(`${request.method} ${path}`);
      if (route) {
        return route(request, params);
      }
      const extra = options.extraRoutes?.[path];
      if (extra) {
        return extra(request);
      }
      const isReadable = request.method === "GET" || request.method === "HEAD";
      const asset = isReadable ? options.assets?.[path] : undefined;
      return asset ? asset() : new Response(null, { status: 404 });
    },
    websocket: options.gateway.websocket,
  };
}

export type {
  GatewayClient,
  ProgramGateway,
  RelayAnswer,
  RelayEvent,
} from "./sse";
