import type { StarterKind } from "~/setup/starters";
import type { SetupScope } from "~/setup/types";
import type { WizardContextKind } from "~/wizard/context";

export type WizardSetupSection = "providers" | "workspace" | "mcp" | "skills";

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
  | { readonly kind: "ask-agent"; readonly question: string }
  | { readonly kind: "open-setup"; readonly section: WizardSetupSection }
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
