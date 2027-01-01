import type { JsonValue } from "~/model/json";
import type { StarterKind } from "~/setup/starters";
import type { SetupScope, SetupSection, SetupSnapshot } from "~/setup/types";
import type { WizardProposal } from "~/wizard/report";

export interface WizardQuestion {
  readonly evidence: string;
  readonly request: string;
}

export interface WizardEffects {
  readonly askAgent?: (
    question: WizardQuestion,
    signal?: AbortSignal
  ) => Promise<string>;
  readonly createStarter?: (
    starter: StarterKind,
    configPath: string
  ) => Promise<string>;
  readonly enableProviders?: (
    scope: SetupScope,
    providers: readonly string[]
  ) => Promise<string>;
  readonly installSkill?: (scope: SetupScope) => Promise<string>;
  readonly launch?: (name: string, input?: JsonValue) => Promise<string>;
  readonly loginClaudeSandbox?: (providerId?: string) => Promise<string>;
  readonly openSetup?: (section: SetupSection) => void;
}

export interface Approval {
  readonly proposal: string;
}

export class ApprovalRequiredError extends Error {
  override readonly name = "ApprovalRequiredError";
}

interface Approved {
  readonly frozen: WizardProposal;
  readonly source: WizardProposal;
}

const issued = new WeakMap<Approval, Approved>();

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
    Object.freeze(value);
  }
  return value;
}

export function approve(proposal: WizardProposal): Approval {
  const approval = Object.freeze({ proposal: proposal.id });
  issued.set(approval, {
    frozen: deepFreeze(structuredClone(proposal)),
    source: proposal,
  });
  return approval;
}

export function requiresApproval(proposal: WizardProposal): boolean {
  return !["manual", "open-setup"].includes(proposal.action.kind);
}

function bind<A extends readonly unknown[], R>(
  effect: ((...args: A) => R) | undefined,
  ...args: A
): (() => R) | undefined {
  return effect && (() => effect(...args));
}

function effectFor(
  { action }: WizardProposal,
  effects: WizardEffects,
  signal?: AbortSignal
): (() => Promise<string>) | undefined {
  switch (action.kind) {
    case "ask-agent":
      return bind(
        effects.askAgent,
        { evidence: action.evidence, request: action.request },
        signal
      );
    case "create-starter":
      return bind(effects.createStarter, action.starter, action.configPath);
    case "enable-providers":
      return bind(effects.enableProviders, action.scope, action.providers);
    case "install-skill":
      return bind(effects.installSkill, action.scope);
    case "run":
      return bind(effects.launch, action.name);
    case "claude-sandbox-login":
      return bind(effects.loginClaudeSandbox, action.providerId);
    case "open-setup": {
      const open = bind(effects.openSetup, action.section);
      return (
        open &&
        (() => {
          open();
          return Promise.resolve(`Opened ${action.section} setup.`);
        })
      );
    }
    default:
      return undefined;
  }
}

export function canApply(
  proposal: WizardProposal,
  effects: WizardEffects
): boolean {
  return effectFor(proposal, effects) !== undefined;
}

function redeem(
  proposal: WizardProposal,
  approval: Approval | undefined
): WizardProposal | undefined {
  const approved = approval === undefined ? undefined : issued.get(approval);
  if (approved?.source !== proposal) {
    return undefined;
  }
  issued.delete(approval as Approval);
  return approved.frozen;
}

export function applyProposal(
  proposal: WizardProposal,
  effects: WizardEffects,
  approval?: Approval,
  signal?: AbortSignal
): Promise<string> {
  if (!canApply(proposal, effects)) {
    return Promise.reject(
      new Error(`"${proposal.title}" cannot be applied here.`)
    );
  }
  const approved = requiresApproval(proposal)
    ? redeem(proposal, approval)
    : proposal;
  if (approved === undefined) {
    return Promise.reject(
      new ApprovalRequiredError(
        `"${proposal.title}" changes something; approve it before it runs.`
      )
    );
  }
  return (effectFor(approved, effects, signal) as () => Promise<string>)();
}

export function manual(
  id: string,
  title: string,
  steps: readonly string[]
): WizardProposal {
  return {
    action: { kind: "manual", steps },
    explanation:
      "Marbles does not edit your source for you. Follow these steps, then restart Marbles or run `marbles list` to check.",
    id,
    title,
  };
}

export function openSetup(
  id: string,
  section: SetupSection,
  title: string
): WizardProposal {
  return {
    action: { kind: "open-setup", section },
    explanation: `Opens the ${section} section of manual setup, where you choose what to change.`,
    id,
    title,
  };
}

export function claudeSandboxLoginProposal(
  id = "claude:sandbox-login",
  providerId?: string
): WizardProposal {
  const authValue =
    providerId && providerId !== "claude-code"
      ? `claude-code:${providerId}`
      : "claude-code";
  return {
    action: {
      kind: "claude-sandbox-login",
      ...(providerId === undefined ? {} : { providerId }),
    },
    explanation: `Runs Claude Code's own sign-in inside a sandbox once and stores credentials under ~/.foundry/auth/claude-code/. Pass auth: "${authValue}" on sandboxes that should use this login.`,
    id,
    title: "Sign in Claude Code for sandboxes (one-time)",
  };
}

export function enableDetected(
  id: string,
  setup: SetupSnapshot | undefined
): readonly WizardProposal[] {
  const offered = (setup?.providers.detected ?? []).filter(
    (entry) => entry.taken === undefined
  );
  if (offered.length === 0) {
    return [];
  }
  const labels = offered.map((entry) => entry.label).join(", ");
  return [
    {
      action: {
        kind: "enable-providers",
        providers: offered.map((entry) => entry.id),
        scope: "global",
      },
      explanation: `Adds exactly ${labels} to this machine's provider configuration so agents can use them. Marbles found them installed here. Nothing else changes, and you can turn them off in setup.`,
      id,
      title: `Enable ${labels}`,
    },
  ];
}
