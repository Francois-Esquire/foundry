import type { SessionMessage, SessionRole } from "../schema";
import type { SessionStore } from "../store";

const ROLE_PAGE_LIMIT = 200;

export async function listActiveMessages(
  store: SessionStore,
  sessionId: string
): Promise<SessionMessage[]> {
  if (store.listActiveMessages !== undefined) {
    return store.listActiveMessages(sessionId);
  }
  return (await store.listMessages(sessionId)).filter(
    (message) => !message.summarized
  );
}

export async function listActiveRoleMessages(
  store: SessionStore,
  sessionId: string,
  role: SessionRole
): Promise<SessionMessage[]> {
  if (store.listMessagesPage !== undefined) {
    const results: SessionMessage[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await store.listMessagesPage(sessionId, {
        ...(cursor === undefined ? {} : { cursor }),
        limit: ROLE_PAGE_LIMIT,
        role,
        summarized: false,
      });
      results.push(...page.items);
      if (page.nextCursor === undefined) {
        return results;
      }
      cursor = page.nextCursor;
    }
  }
  return (await listActiveMessages(store, sessionId)).filter(
    (message) => message.role === role
  );
}

export async function listFoldHistory(
  store: SessionStore,
  sessionId: string,
  messageId: string
): Promise<SessionMessage[]> {
  const active = await listActiveMessages(store, sessionId);
  if (active.some((message) => message.id === messageId)) {
    return active;
  }
  const target = await store.getMessage(messageId);
  if (target === null || target.sessionId !== sessionId) {
    return [];
  }
  return store.listMessages(sessionId);
}
