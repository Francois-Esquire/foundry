export function fakeFetch(
  respond: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
): typeof globalThis.fetch {
  return Object.assign(respond, { preconnect: () => undefined });
}
