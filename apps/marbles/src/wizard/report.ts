import type { StarterKind } from "~/setup/starters";
import type { SetupScope, SetupSection } from "~/setup/types";
import type { WizardContextKind } from "~/wizard/context";

type WizardAction =
  | {
      readonly configPath: string;
      readonly kind: "create-starter";
      readonly starter: StarterKind;
    }
  | {
      readonly kind: "enable-providers";
      readonly providers: readonly string[];
      readonly scope: SetupScope;
    }
  | { readonly kind: "install-skill"; readonly scope: SetupScope }
  | { readonly kind: "run"; readonly name: string }
  | {
      readonly evidence: string;
      readonly kind: "ask-agent";
      readonly request: string;
    }
  | { readonly kind: "claude-sandbox-login"; readonly providerId?: string }
  | { readonly kind: "open-setup"; readonly section: SetupSection }
  | { readonly kind: "manual"; readonly steps: readonly string[] };

export interface WizardProposal {
  readonly action: WizardAction;
  readonly explanation: string;
  readonly id: string;
  readonly title: string;
}

export interface WizardFact {
  readonly label: string;
  readonly value: string;
}

export interface WizardReport {
  readonly context: WizardContextKind;
  readonly guide: readonly string[];
  readonly inferred: readonly string[];
  readonly observed: readonly WizardFact[];
  readonly proposals: readonly WizardProposal[];
  readonly title: string;
}
