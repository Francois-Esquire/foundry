import { connect as connectSocket, type Socket } from "node:net";

export function dialSocket(path: string, timeoutMs?: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(path);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      socket.off("connect", onConnect);
      socket.off("error", onError);
    };
    const onConnect = (): void => {
      cleanup();
      resolve(socket);
    };
    const onError = (error: Error): void => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        socket.destroy();
        reject(new Error("socket connect timed out"));
      }, timeoutMs);
    }
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

export function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  what: string,
  makeError: (message: string) => Error = (message) => new Error(message)
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(makeError(`${what} timed out`)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export function codedError(
  code: string,
  text: string
): Error & { code: string } {
  return Object.assign(new Error(text), { code });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
