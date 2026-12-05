import {
  failureDetails,
  type ProgramGateway,
  type RelayAnswer,
  relayObserve,
  singleSseError,
} from "./sse";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonContentType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  if (!raw) {
    return false;
  }
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function unsupportedMediaType(): Response {
  return Response.json(
    {
      code: "invalid-input",
      message: "Expected application/json",
      ok: false,
    } satisfies RelayAnswer,
    { status: 415 }
  );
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

export async function handleAgentRun(
  gateway: ProgramGateway,
  alias: string,
  request: Request
): Promise<Response> {
  if (!isJsonContentType(request)) {
    return unsupportedMediaType();
  }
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
  if (!isJsonContentType(request)) {
    return unsupportedMediaType();
  }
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
  if (!isJsonContentType(request)) {
    return unsupportedMediaType();
  }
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
  if (!isJsonContentType(request)) {
    return unsupportedMediaType();
  }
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
