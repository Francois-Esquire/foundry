import type { StarterKind } from "~/setup/starters";
import type { SetupScope } from "~/setup/types";
import type { WizardProposal, WizardSetupSection } from "~/wizard/report";

export interface WizardEffects {
  readonly askAgent?: (question: string) => Promise<string>;
  readonly createStarter?: (
    starter: StarterKind,
    configPath: string
  ) => Promise<string>;
  readonly enableProviders?: (scope: SetupScope) => Promise<string>;
  readonly installSkill?: (scope: SetupScope) => Promise<string>;
  readonly launch?: (name: string) => Promise<string>;
  readonly openSetup?: (section: WizardSetupSection) => void;
}

export interface Approval {
  readonly proposal: string;
}

export class ApprovalRequiredError extends Error {
  override readonly name = "ApprovalRequiredError";
}

const issued = new WeakSet<Approval>();

export function approve(proposal: WizardProposal): Approval {
  const approval = Object.freeze({ proposal: proposal.id });
  issued.add(approval);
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
  effects: WizardEffects
): (() => Promise<string>) | undefined {
  switch (action.kind) {
    case "ask-agent":
      return bind(effects.askAgent, action.question);
    case "create-starter":
      return bind(effects.createStarter, action.starter, action.configPath);
    case "enable-providers":
      return bind(effects.enableProviders, action.scope);
    case "install-skill":
      return bind(effects.installSkill, action.scope);
    case "run":
      return bind(effects.launch, action.name);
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

export function applyProposal(
  proposal: WizardProposal,
  effects: WizardEffects,
  approval?: Approval
): Promise<string> {
  const effect = effectFor(proposal, effects);
  if (effect === undefined) {
    return Promise.reject(
      new Error(`"${proposal.title}" cannot be applied here.`)
    );
  }
  const approved =
    approval !== undefined &&
    issued.has(approval) &&
    approval.proposal === proposal.id;
  if (requiresApproval(proposal) && !approved) {
    return Promise.reject(
      new ApprovalRequiredError(
        `"${proposal.title}" changes something; approve it before it runs.`
      )
    );
  }
  return effect();
}
