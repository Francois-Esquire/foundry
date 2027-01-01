import { NativeSessionBindings, Sessions } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";

export async function assertSandboxSessionState(
  store: SessionStore,
  sessionId: string,
  harness: string,
  containerId: string,
  options?: { readonly dryRun?: boolean }
): Promise<void> {
  if (!(sessionId.trim() && harness.trim() && containerId.trim())) {
    throw new Error(
      "Sandbox session state requires non-empty sessionId, harness, and containerId."
    );
  }
  const messages = await store.listMessages(sessionId);
  const environment = messages
    .map((message) => message.metadata?.harnessEnvironment)
    .reverse()
    .find((value) => value?.harness === harness);

  const { hasScoped, latestUnscoped } = NativeSessionBindings.inspect(
    messages,
    harness
  );
  if (environment === undefined && latestUnscoped !== undefined && !hasScoped) {
    throw new Error(
      `Native history unavailable for ${harness} session "${sessionId}". Keep its sandbox open or start a new session; a replacement container cannot resume the old CLI history.`
    );
  }
  if (options?.dryRun === true || environment?.id === containerId) {
    return;
  }

  const sessions = new Sessions({ store });
  if (!(await sessions.getSession(sessionId))) {
    await sessions.createSession({ id: sessionId });
  }

  const metadata = { harnessEnvironment: { harness, id: containerId } };
  if (
    environment !== undefined &&
    (await NativeSessionBindings.quarantineUnscoped(store, {
      harness,
      metadata,
      reasonId: environment.id,
      sessionId,
    }))
  ) {
    return;
  }

  await sessions.appendMessage({
    metadata,
    parts: [],
    role: "system",
    sessionId,
  });
}
