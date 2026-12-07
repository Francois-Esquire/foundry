const { Bun } = globalThis;
const gatewayModes = new WeakMap();
const closedSockets = [{ code: 0, reason: "" }].slice(1);
const server = Bun.serve({
  fetch(request, gateway) {
    const url = new URL(request.url);
    if (
      url.pathname === "/_foundry/module-gateway" &&
      gateway.upgrade(request)
    ) {
      return;
    }
    if (url.pathname === "/_foundry/health") {
      return Response.json({
        bunRevision: Bun.revision,
        bunVersion: Bun.version,
        closedSockets,
        connection: request.headers.get("connection"),
        status: "ready",
      });
    }
    return new Response("Not found", { status: 404 });
  },
  port: Number(process.env.PORT ?? 3000),
  websocket: {
    close(socket, code, reason) {
      gatewayModes.delete(socket);
      closedSockets.push({ code, reason });
    },
    message(socket, message) {
      if (typeof message !== "string") {
        socket.close(1003, "Gateway accepts JSON text frames");
        return;
      }
      try {
        const frame = JSON.parse(message);
        if (
          typeof frame === "object" &&
          frame !== null &&
          "kind" in frame &&
          frame.kind === "heartbeat" &&
          gatewayModes.has(socket)
        ) {
          socket.send(
            JSON.stringify({ kind: "heartbeat", sequence: frame.sequence })
          );
          return;
        }
        if (
          typeof frame !== "object" ||
          frame === null ||
          Array.isArray(frame) ||
          frame.kind !== "hello" ||
          frame.protocol !== 1 ||
          (frame.mode !== "development" && frame.mode !== "runtime")
        ) {
          socket.close(1002, "Gateway hello is invalid");
          return;
        }
        gatewayModes.set(socket, frame.mode);
        socket.send(
          JSON.stringify({ kind: "ready", mode: frame.mode, protocol: 1 })
        );
      } catch {
        socket.close(1007, "Gateway frame is not JSON");
      }
    },
  },
});
process.stdout.write(`${String(server.port)}\n`);
