import type { HarnessSession } from "@foundry/agents/harness";

type SessionOverrides = Partial<
  Pick<
    HarnessSession,
    "close" | "detach" | "generate" | "interrupt" | "stopActivity" | "stream"
  >
>;

export function wrapSession(
  session: HarnessSession,
  overrides: SessionOverrides
): HarnessSession {
  const close = overrides.close ?? session.close?.bind(session);
  const detach = overrides.detach ?? session.detach?.bind(session);
  const stopActivity =
    overrides.stopActivity ?? session.stopActivity?.bind(session);
  const { generate, stream } = overrides;
  return {
    get activity() {
      return session.activity;
    },
    get capabilities() {
      return session.capabilities;
    },
    ...(close ? { close } : {}),
    ...(detach ? { detach } : {}),
    generate:
      generate ??
      (stream
        ? (input, options) => stream(input, options).message
        : (input, options) => session.generate(input, options)),
    interrupt: overrides.interrupt ?? (() => session.interrupt()),
    get route() {
      return session.route;
    },
    get sessionId() {
      return session.sessionId;
    },
    steer: (input) => session.steer(input),
    ...(stopActivity ? { stopActivity } : {}),
    get store() {
      return session.store;
    },
    stream: stream ?? ((input, options) => session.stream(input, options)),
  };
}
