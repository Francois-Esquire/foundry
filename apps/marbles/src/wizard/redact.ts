import type { SetupSnapshot } from "~/setup/types";
import type { WizardContext, WizardRun } from "~/wizard/context";

export const REDACTED = "[redacted]";

const MIN_SECRET_LENGTH = 8;
const SECRET_NAME =
  /(?:token|secret|password|passwd|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key)/i;
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
const SCHEME_CREDENTIAL = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_CREDENTIAL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)([^\s"',}]{4,})/gi;

export function secretValues(
  env: Readonly<Record<string, string | undefined>>
): readonly string[] {
  return Object.entries(env).flatMap(([name, value]) =>
    SECRET_NAME.test(name) &&
    value !== undefined &&
    value.length >= MIN_SECRET_LENGTH
      ? [value]
      : []
  );
}

export function redact(text: string, secrets: readonly string[] = []): string {
  let clean = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= MIN_SECRET_LENGTH) {
      clean = clean.replaceAll(secret, REDACTED);
    }
  }
  for (const shape of TOKEN_SHAPES) {
    clean = clean.replace(shape, REDACTED);
  }
  return clean
    .replace(SCHEME_CREDENTIAL, `$1 ${REDACTED}`)
    .replace(URL_CREDENTIAL, `$1${REDACTED}@`)
    .replace(ASSIGNMENT, `$1$2${REDACTED}`);
}

function sanitizeSetup(setup: SetupSnapshot, secrets: readonly string[]) {
  return {
    ...setup,
    providers: {
      ...setup.providers,
      detected: setup.providers.detected.map(
        ({ settings: _settings, ...entry }) => entry
      ),
      unavailable: setup.providers.unavailable.map((entry) => ({
        ...entry,
        reason: redact(entry.reason, secrets),
      })),
    },
    ...(setup.settingsProblem === undefined
      ? {}
      : { settingsProblem: redact(setup.settingsProblem, secrets) }),
  };
}

function sanitizeRun(run: WizardRun, secrets: readonly string[]): WizardRun {
  const clean = (text: string) => redact(text, secrets);
  return {
    ...run,
    ...(run.error === undefined ? {} : { error: clean(run.error) }),
    ...(run.failedStep === undefined
      ? {}
      : {
          failedStep: {
            name: run.failedStep.name,
            ...(run.failedStep.error === undefined
              ? {}
              : { error: clean(run.failedStep.error) }),
          },
        }),
    logs: run.logs.map((entry) => ({
      ...entry,
      message: clean(entry.message),
    })),
  };
}

export function sanitizeContext(
  context: WizardContext,
  secrets: readonly string[]
): WizardContext {
  const setup =
    "setup" in context && context.setup !== undefined
      ? { setup: sanitizeSetup(context.setup, secrets) }
      : {};
  switch (context.kind) {
    case "config-error":
      return {
        ...context,
        ...setup,
        message: redact(context.message, secrets),
      };
    case "provider-unavailable":
      return {
        ...context,
        setup: sanitizeSetup(context.setup, secrets),
        ...(context.reason === undefined
          ? {}
          : { reason: redact(context.reason, secrets) }),
      };
    case "run-failure":
    case "run-blocked":
      return { ...context, ...setup, run: sanitizeRun(context.run, secrets) };
    case "onboarding":
      return { ...context, setup: sanitizeSetup(context.setup, secrets) };
    case "compose":
      return { ...context, goal: redact(context.goal, secrets) };
    case "help":
      return context.topic === undefined
        ? context
        : { ...context, topic: redact(context.topic, secrets) };
    default:
      return context;
  }
}
