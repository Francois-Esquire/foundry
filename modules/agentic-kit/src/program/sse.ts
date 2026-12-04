export interface GatewayClient {
  call(
    alias: string,
    input: unknown,
    options?: { readonly signal?: AbortSignal }
  ): Promise<unknown>;
  observe(
    alias: string,
    input: unknown,
    options?: { readonly signal?: AbortSignal }
  ): AsyncIterable<unknown>;
}

export interface ProgramGateway<TWebSocket = unknown> {
  readonly client: GatewayClient | undefined;
  readonly websocket: TWebSocket;
}

export type RelayAnswer<T = unknown> =
  | { readonly ok: true; readonly output: T }
  | { readonly code: string; readonly message: string; readonly ok: false };

export type RelayEvent<T = unknown> =
  | { readonly event: T; readonly kind: "gateway-event" }
  | {
      readonly code: string;
      readonly kind: "gateway-error";
      readonly message: string;
    }
  | { readonly kind: "gateway-complete" };

const SSE_HEADERS = {
  "cache-control": "no-store",
  "content-type": "text/event-stream",
} as const;

const encoder = new TextEncoder();

function failureDetails(error: unknown): {
  code: string;
  message: string;
} {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : "provider-failure";
  const message =
    error instanceof Error && error.message
      ? error.message
      : "Gateway request failed";
  return { code, message };
}

function sseFrame(payload: RelayEvent): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

export function singleSseError(code: string, message: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(sseFrame({ code, kind: "gateway-error", message }));
      controller.close();
    },
  });
  return new Response(body, { headers: SSE_HEADERS });
}

function observeClient(
  client: GatewayClient,
  request: Request,
  alias: string,
  input: unknown
): Response {
  const controller = new AbortController();
  let iterator: AsyncIterator<unknown> | null = null;
  let streamControllerRef: ReadableStreamDefaultController<Uint8Array> | null =
    null;
  let streamClosed = false;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    request.signal.removeEventListener("abort", onAbort);
    if (!controller.signal.aborted) {
      controller.abort();
    }
    if (iterator?.return) {
      Promise.resolve(iterator.return()).catch(() => undefined);
    }
  };

  const safeClose = (
    streamCtrl: ReadableStreamDefaultController<Uint8Array> | null
  ) => {
    if (streamCtrl && !streamClosed) {
      streamClosed = true;
      try {
        streamCtrl.close();
      } catch {
        // Stream was already closed by the consumer.
      }
    }
    cleanup();
  };

  const onAbort = () => {
    safeClose(streamControllerRef);
  };

  request.signal.addEventListener("abort", onAbort, { once: true });

  const safeEnqueue = (
    streamCtrl: ReadableStreamDefaultController<Uint8Array>,
    payload: RelayEvent
  ) => {
    if (streamClosed || controller.signal.aborted) {
      return;
    }
    try {
      streamCtrl.enqueue(sseFrame(payload));
    } catch {
      streamClosed = true;
      cleanup();
    }
  };

  try {
    iterator = client
      .observe(alias, input, { signal: controller.signal })
      [Symbol.asyncIterator]();
  } catch (error) {
    cleanup();
    const details = failureDetails(error);
    return singleSseError(details.code, details.message);
  }

  const activeIterator = iterator;
  const stream = new ReadableStream<Uint8Array>(
    {
      cancel() {
        streamClosed = true;
        cleanup();
      },
      async pull(streamController) {
        streamControllerRef = streamController;
        if (streamClosed || controller.signal.aborted) {
          safeClose(streamController);
          return;
        }
        try {
          const next = await activeIterator.next();
          if (streamClosed || controller.signal.aborted) {
            safeClose(streamController);
            return;
          }
          if (next.done) {
            safeEnqueue(streamController, { kind: "gateway-complete" });
            safeClose(streamController);
            return;
          }
          safeEnqueue(streamController, {
            event: next.value,
            kind: "gateway-event",
          });
        } catch (error) {
          if (!(streamClosed || controller.signal.aborted)) {
            const details = failureDetails(error);
            safeEnqueue(streamController, {
              ...details,
              kind: "gateway-error",
            });
          }
          safeClose(streamController);
        }
      },
      start(streamController) {
        streamControllerRef = streamController;
      },
    },
    { highWaterMark: 0 }
  );

  return new Response(stream, { headers: SSE_HEADERS });
}

export function relayObserve(
  gateway: ProgramGateway,
  request: Request,
  alias: string,
  input: unknown
): Response {
  const { client } = gateway;
  if (!client) {
    return singleSseError("transport-closed", "Gateway transport is closed");
  }
  if (request.signal.aborted) {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
      { headers: SSE_HEADERS }
    );
  }
  return observeClient(client, request, alias, input);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorJson(code: string, message: string): Response {
  return Response.json({ code, message, ok: false } satisfies RelayAnswer);
}

function relayCall(
  gateway: ProgramGateway,
  alias: string,
  input: unknown,
  signal: AbortSignal
): Promise<Response> {
  if (!gateway.client) {
    return Promise.resolve(
      errorJson("transport-closed", "Gateway transport is closed")
    );
  }
  return gateway.client
    .call(alias, input, { signal })
    .then((output) => Response.json({ ok: true, output } satisfies RelayAnswer))
    .catch((error: unknown) => {
      const { code, message } = failureDetails(error);
      return errorJson(code, message);
    });
}

export function watchInput(params: URLSearchParams): Record<string, unknown> {
  const contentId = params.get("contentId");
  const digest = params.get("digest");
  const artifactId = params.get("artifactId");
  const path = params.get("path");
  return {
    ...(contentId && digest ? { after: { contentId, digest } } : {}),
    ...(artifactId
      ? { artifactId, ...(path ? { path } : {}) }
      : { binding: params.get("binding") ?? "" }),
  };
}

export async function handleAgentRun(
  gateway: ProgramGateway,
  alias: string,
  request: Request
): Promise<Response> {
  const body = await request.json().catch(() => null);
  if (!isRecord(body)) {
    return errorJson("invalid-input", "Agent run input must be a JSON object");
  }
  const delegated = body.delegateCapabilities;
  if (
    delegated !== undefined &&
    (!Array.isArray(delegated) || delegated.length > 0)
  ) {
    return errorJson(
      "invalid-input",
      "Agent runs cannot delegate capabilities"
    );
  }
  return relayCall(
    gateway,
    alias,
    { ...body, delegateCapabilities: [] },
    request.signal
  );
}

export async function handleAgentCancel(
  gateway: ProgramGateway,
  alias: string,
  request: Request
): Promise<Response> {
  const body = await request.json().catch(() => null);
  if (!isRecord(body)) {
    return errorJson("invalid-input", "Cancel input must be a JSON object");
  }
  const execution =
    typeof body.execution === "string" && body.execution.length > 0
      ? body.execution
      : undefined;
  const reqId =
    typeof body.request === "string" && body.request.length > 0
      ? body.request
      : undefined;
  if (Boolean(execution) === Boolean(reqId)) {
    return errorJson(
      "invalid-input",
      "Provide either execution or request to cancel an agent run"
    );
  }
  return relayCall(
    gateway,
    alias,
    execution ? { execution } : { request: reqId },
    request.signal
  );
}

export async function handleAiStream(
  gateway: ProgramGateway,
  alias: string,
  request: Request
): Promise<Response> {
  const body = await request.json().catch(() => null);
  if (!isRecord(body)) {
    return singleSseError(
      "invalid-input",
      "AI stream input must be a JSON object"
    );
  }
  return relayObserve(gateway, request, alias, body);
}

export async function relayAllowlisted(
  gateway: ProgramGateway,
  request: Request,
  allowed: ReadonlySet<string>
): Promise<Response> {
  const body = await request.json().catch(() => null);
  if (
    !(
      isRecord(body) &&
      typeof body.alias === "string" &&
      allowed.has(body.alias)
    )
  ) {
    return errorJson("unknown-alias", "Alias is not allowed on this endpoint");
  }
  return relayCall(gateway, body.alias, body.input, request.signal);
}
