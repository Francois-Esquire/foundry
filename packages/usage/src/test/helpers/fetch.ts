export const fakeFetch = (
  respond: (
    url: string | URL | Request,
    init?: RequestInit
  ) => Promise<Response>
): typeof fetch => respond as unknown as typeof fetch;
