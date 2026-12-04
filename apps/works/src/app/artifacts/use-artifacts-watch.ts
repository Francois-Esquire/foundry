import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { worksApi } from "~/app/api/client";
import type { ArtifactWatchEvent } from "~/shared/artifacts";

const INITIAL_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 4000;

async function invalidateArtifactQueries(
  queryClient: QueryClient,
  artifactId?: string
): Promise<void> {
  await queryClient.invalidateQueries({
    queryKey: worksApi().artifacts.list.key(),
  });
  if (artifactId !== undefined) {
    await queryClient.invalidateQueries({
      queryKey: worksApi().artifacts.get.queryKey({
        input: { id: artifactId },
      }),
    });
  }
}

async function applyWatchEvent(
  event: ArtifactWatchEvent,
  queryClient: QueryClient,
  artifactId?: string
): Promise<void> {
  if (event.type === "ready" || event.type === "resync") {
    await invalidateArtifactQueries(queryClient, artifactId);
    return;
  }
  await queryClient.invalidateQueries({
    queryKey: worksApi().artifacts.list.key(),
  });
  if (artifactId !== undefined && event.ids.includes(artifactId)) {
    await queryClient.invalidateQueries({
      queryKey: worksApi().artifacts.get.queryKey({
        input: { id: artifactId },
      }),
    });
  }
}

function waitForBackoff(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function consumeStream(
  signal: AbortSignal,
  queryClient: QueryClient,
  artifactId?: string
): Promise<void> {
  const stream = await worksApi().artifacts.watch.call(undefined, { signal });
  for await (const event of stream) {
    if (signal.aborted) {
      return;
    }
    await applyWatchEvent(event, queryClient, artifactId);
  }
}

export function useArtifactsWatch(artifactId?: string): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    const controller = new AbortController();
    let backoffMs = INITIAL_BACKOFF_MS;

    async function subscribe() {
      while (!controller.signal.aborted) {
        try {
          await consumeStream(controller.signal, queryClient, artifactId);
          backoffMs = INITIAL_BACKOFF_MS;
        } catch {
          if (controller.signal.aborted) {
            return;
          }
        }
        if (controller.signal.aborted) {
          return;
        }
        await waitForBackoff(backoffMs, controller.signal);
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }

    subscribe().catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, [artifactId, queryClient]);
}
