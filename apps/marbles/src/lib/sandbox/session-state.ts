import type { SessionMessage, SessionPart } from "@foundry/agents/session";
import { Sessions } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";

type HarnessSessionPart = Extract<SessionPart, { type: "harness_session" }>;

function inspectHarnessBindings(
  messages: readonly SessionMessage[],
  harness: string
): {
  readonly hasScoped: boolean;
  readonly latestUnscoped: HarnessSessionPart | undefined;
} {
  let latestUnscoped: HarnessSessionPart | undefined;
  let hasScoped = false;
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "harness_session" || part.harness !== harness) {
        continue;
      }
      if (part.providerInstanceId === undefined) {
        latestUnscoped = part;
      } else {
        hasScoped = true;
      }
    }
  }
  return { hasScoped, latestUnscoped };
}

function legacyAttributionParts(
  harness: string,
  previousContainerId: string | undefined,
  latestUnscoped: HarnessSessionPart | undefined,
  hasScoped: boolean
): SessionPart[] {
  if (
    previousContainerId === undefined ||
    latestUnscoped === undefined ||
    hasScoped
  ) {
    return [];
  }
  return [
    {
      harness,
      nativeSessionId: latestUnscoped.nativeSessionId,
      providerInstanceId: `legacy-sandbox:${encodeURIComponent(previousContainerId)}`,
      ...(latestUnscoped.throughMessageId === undefined
        ? {}
        : { throughMessageId: latestUnscoped.throughMessageId }),
      type: "harness_session",
    },
  ];
}

export async function assertGuestSessionState(
  store: SessionStore,
  sessionId: string,
  harness: string,
  containerId: string
): Promise<void> {
  if (!(sessionId.trim() && harness.trim() && containerId.trim())) {
    throw new Error(
      "Sandbox guest session state requires non-empty sessionId, harness, and containerId."
    );
  }
  const messages = await store.listMessages(sessionId);
  const environment = messages
    .map((message) => message.metadata?.harnessEnvironment)
    .reverse()
    .find((value) => value?.harness === harness);

  const { hasScoped, latestUnscoped } = inspectHarnessBindings(
    messages,
    harness
  );
  if (environment === undefined && latestUnscoped !== undefined && !hasScoped) {
    throw new Error(
      `Native history unavailable for ${harness} session "${sessionId}". Keep its sandbox open or start a new session; a replacement VM cannot resume the old CLI history.`
    );
  }
  if (environment?.id === containerId) {
    return;
  }

  const sessions = new Sessions({ store });
  if (!(await sessions.getSession(sessionId))) {
    await sessions.createSession({ id: sessionId });
  }

  await sessions.appendMessage({
    metadata: { harnessEnvironment: { harness, id: containerId } },
    parts: legacyAttributionParts(
      harness,
      environment?.id,
      latestUnscoped,
      hasScoped
    ),
    role: "system",
    sessionId,
  });
}
