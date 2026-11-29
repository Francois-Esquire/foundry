import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import OPENAI from "../fixtures/openai-compatible.json";
import VERCEL from "../fixtures/vercel-gateway.json";

export interface Received {
  readonly body: Record<string, unknown>;
  readonly headers: IncomingHttpHeaders;
  readonly method: string;
  readonly path: string;
}

export type Answer = (request: Received, response: ServerResponse) => void;

export interface FakeApi {
  answer: Answer;
  close(): Promise<void>;
  readonly received: Received[];
  readonly url: string;
}

export async function fakeApi(answer: Answer): Promise<FakeApi> {
  const received: Received[] = [];
  const api = { answer } as FakeApi;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const entry: Received = {
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      headers: request.headers,
      method: request.method ?? "GET",
      path: request.url ?? "/",
    };
    received.push(entry);
    api.answer(entry, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return Object.assign(api, {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
    received,
    url: `http://127.0.0.1:${port}`,
  });
}

export function reply(
  response: ServerResponse,
  body: unknown,
  status = 200
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

function events(response: ServerResponse, parts: readonly unknown[]): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const part of parts) {
    response.write(`data: ${JSON.stringify(part)}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

export const openAiCompatible: Answer = (request, response) => {
  const [path] = request.path.split("?");
  if (path?.endsWith("/models")) {
    reply(response, OPENAI.models);
  } else if (path?.endsWith("/chat/completions")) {
    if (request.body.stream === true) {
      events(response, OPENAI.chunks);
    } else {
      reply(response, OPENAI.chat);
    }
  } else if (path?.endsWith("/embeddings")) {
    reply(response, OPENAI.embeddings);
  } else if (path?.endsWith("/images/generations")) {
    reply(response, OPENAI.images);
  } else {
    reply(response, { error: "not found" }, 404);
  }
};

export const vercelGateway: Answer = (request, response) => {
  const [path] = request.path.split("?");
  if (path?.endsWith("/models")) {
    reply(response, VERCEL.models);
  } else if (path?.endsWith("/language-model")) {
    if (request.headers["ai-language-model-streaming"] === "true") {
      events(response, VERCEL.stream);
    } else {
      reply(response, VERCEL.generate);
    }
  } else if (path?.endsWith("/embedding-model")) {
    reply(response, VERCEL.embedding);
  } else if (path?.endsWith("/image-model")) {
    reply(response, VERCEL.image);
  } else {
    reply(response, { error: "not found" }, 404);
  }
};
