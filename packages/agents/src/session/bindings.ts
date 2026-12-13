import type { MessageMetadata, SessionMessage, SessionPart } from "../schema";
import type { SessionStore } from "../store";
import { listActiveRoleMessages } from "./queries";
import { Sessions } from "./sessions";

export type HarnessSessionPart = Extract<
  SessionPart,
  { type: "harness_session" }
>;

export interface NativeSessionBinding {
  readonly nativeSessionId: string;
  readonly providerInstanceId?: string;
  readonly throughMessageId?: string;
}

function buildPart(options: {
  readonly harness: string;
  readonly nativeSessionId: string;
  readonly providerInstanceId?: string;
  readonly throughMessageId?: string;
}): HarnessSessionPart {
  return {
    harness: options.harness,
    nativeSessionId: options.nativeSessionId,
    ...(options.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: options.providerInstanceId }),
    ...(options.throughMessageId === undefined
      ? {}
      : { throughMessageId: options.throughMessageId }),
    type: "harness_session",
  };
}

function harnessParts(
  messages: readonly SessionMessage[],
  harness: string
): HarnessSessionPart[] {
  return messages.flatMap((message) =>
    message.role === "system" && !message.summarized
      ? message.parts.filter(
          (part): part is HarnessSessionPart =>
            part.type === "harness_session" && part.harness === harness
        )
      : []
  );
}

function scanBindings(
  messages: readonly SessionMessage[],
  harness: string,
  providerInstanceId?: string
): {
  readonly exact?: HarnessSessionPart;
  readonly hasRealScoped: boolean;
  readonly hasScoped: boolean;
  readonly latestUnscoped?: HarnessSessionPart;
} {
  let exact: HarnessSessionPart | undefined;
  let hasRealScoped = false;
  let hasScoped = false;
  let latestUnscoped: HarnessSessionPart | undefined;
  for (const part of harnessParts(messages, harness)) {
    if (part.providerInstanceId?.startsWith("quarantined:")) {
      hasScoped = true;
      latestUnscoped = undefined;
      if (providerInstanceId === undefined) {
        exact = undefined;
      }
      continue;
    }
    if (part.providerInstanceId === providerInstanceId) {
      exact = part;
    }
    if (part.providerInstanceId === undefined) {
      latestUnscoped = part;
    } else {
      hasRealScoped = true;
      hasScoped = true;
    }
  }
  return {
    ...(exact === undefined ? {} : { exact }),
    hasRealScoped,
    hasScoped,
    ...(latestUnscoped === undefined ? {} : { latestUnscoped }),
  };
}

export const NativeSessionBindings = {
  buildPart,

  inspect(messages: readonly SessionMessage[], harness: string) {
    const { hasScoped, latestUnscoped } = scanBindings(messages, harness);
    return {
      hasScoped,
      ...(latestUnscoped === undefined ? {} : { latestUnscoped }),
    };
  },

  async latest(
    store: SessionStore,
    options: {
      readonly harness: string;
      readonly providerInstanceId?: string;
      readonly sessionId: string;
    }
  ): Promise<NativeSessionBinding | undefined> {
    const { exact, hasScoped, latestUnscoped } = scanBindings(
      await listActiveRoleMessages(store, options.sessionId, "system"),
      options.harness,
      options.providerInstanceId
    );
    const chosen =
      exact ??
      (options.providerInstanceId !== undefined && !hasScoped
        ? latestUnscoped
        : undefined);
    if (chosen === undefined) {
      return undefined;
    }
    const { harness: _harness, type: _type, ...binding } = chosen;
    return binding;
  },

  async quarantineUnscoped(
    store: SessionStore,
    options: {
      readonly harness: string;
      readonly metadata?: MessageMetadata;
      readonly reasonId: string;
      readonly sessionId: string;
    }
  ): Promise<boolean> {
    if ((await store.getSession(options.sessionId)) === null) {
      return false;
    }
    const { hasRealScoped, latestUnscoped } = scanBindings(
      await listActiveRoleMessages(store, options.sessionId, "system"),
      options.harness
    );
    if (hasRealScoped || latestUnscoped === undefined) {
      return false;
    }
    await new Sessions({ store }).appendMessage({
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      parts: [
        buildPart({
          harness: options.harness,
          nativeSessionId: latestUnscoped.nativeSessionId,
          providerInstanceId: NativeSessionBindings.scopeOf(
            "quarantined",
            options.reasonId
          ),
          throughMessageId: latestUnscoped.throughMessageId,
        }),
      ],
      role: "system",
      sessionId: options.sessionId,
    });
    return true;
  },

  scopeOf(...parts: readonly string[]): string {
    return parts.map((part) => encodeURIComponent(part)).join(":");
  },
};
