import {
  createModuleRelay,
  type ProgramGateway,
} from "@foundry/agentic-kit/program";
import { file, serve, type WebSocketHandler } from "bun";

const sdk = (await import(new URL("./sdk.js", import.meta.url).href)) as {
  createProgramGateway(): ProgramGateway<WebSocketHandler<undefined>>;
};
const gateway = sdk.createProgramGateway();

const asset = (name: string, type: string) =>
  new Response(file(new URL(name, import.meta.url)), {
    headers: { "content-type": type },
  });

const relay = createModuleRelay({
  agentCancel: "agent-cancel",
  agentRun: "agent-run",
  agentStream: "agent-stream",
  aiStream: "ai-stream",
  artifacts: {
    calls: ["binding", "read", "save", "create", "files"],
    watch: "watch",
  },
  assets: {
    "/": () => asset("./view.html", "text/html; charset=utf-8"),
    "/agentic.css": () => asset("./agentic.css", "text/css; charset=utf-8"),
    "/view.js": () => asset("./view.js", "text/javascript; charset=utf-8"),
    "/workflows": () => asset("./workflows.html", "text/html; charset=utf-8"),
    "/workflows.js": () =>
      asset("./workflows.js", "text/javascript; charset=utf-8"),
  },
  execution: {
    calls: ["start", "cancel"],
    watch: "runs",
  },
  gateway,
  theme: "theme",
});

const server = serve({
  fetch: relay.fetch,
  hostname: "0.0.0.0",
  port: Number(process.env.PORT ?? 3000),
  websocket: relay.websocket,
});

process.stdout.write(`listening ${String(server.port)}\n`);
