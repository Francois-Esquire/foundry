import type { ArtifactEntryClient, ReceiptEvidence } from "../draft/types";
import type { AiUsage, ModuleGatewayClient } from "../view/gateway";
import type { ProposalBase, ProposalBaseSnapshot } from "./proposal";
import type { CommandTransport } from "./run";
import type { CompanionArtifactDraft, RejectedScriptLine } from "./script";

export type CommandStatus =
  | "answer"
  | "cancelling"
  | "failed"
  | "idle"
  | "proposed"
  | "running"
  | "stale"
  | "starting";

export function isActiveCommandStatus(status: CommandStatus): boolean {
  return (
    status === "starting" || status === "running" || status === "cancelling"
  );
}

export type CommandPhase =
  | "answer"
  | "cancelling"
  | "failed"
  | "idle"
  | "queued"
  | "ready"
  | "stale"
  | "starting"
  | "streaming"
  | "validating";

export type CompanionCreationStatus =
  | "created"
  | "creating"
  | "failed"
  | "pending"
  | "uncertain";

interface CompanionCreationBase {
  readonly content: string;
  readonly mime: string;
  readonly name: string;
  readonly path: string;
  readonly request: string;
}

export type CompanionCreationState =
  | (CompanionCreationBase & {
      readonly status: "pending";
    })
  | (CompanionCreationBase & {
      readonly status: "creating";
    })
  | (CompanionCreationBase & {
      readonly artifactId: string;
      readonly evidence: ReceiptEvidence;
      readonly status: "created";
    })
  | (CompanionCreationBase & {
      readonly error: string;
      readonly status: "uncertain";
    })
  | (CompanionCreationBase & {
      readonly error: string;
      readonly status: "failed";
    });

export interface CommandStepRecord {
  readonly step: number;
  readonly toolName?: string;
}

export interface CommandError {
  readonly cause?: unknown;
  readonly code: string;
  readonly message: string;
}

export interface CommandState<TProposal> {
  readonly answer: string | null;
  readonly base: ProposalBase | null;
  readonly companions: readonly CompanionCreationState[];
  readonly error: CommandError | null;
  readonly execution: string | null;
  readonly model: string | null;
  readonly narration: readonly string[];
  readonly phase: CommandPhase;
  readonly planeOpen: boolean;
  readonly prompt: string;
  readonly proposal: TProposal | null;
  readonly provider: string | null;
  readonly readOnly: boolean;
  readonly rejectedLines: readonly RejectedScriptLine[];
  readonly request: string | null;
  readonly scopeLabel: string;
  readonly status: CommandStatus;
  readonly steps: readonly CommandStepRecord[];
  readonly streamText: string;
  readonly transport: "inline" | "sweeping" | null;
  readonly usage: AiUsage | null;
}

export type CommandBuildResult<TProposal> =
  | {
      readonly companions?: readonly CompanionArtifactDraft[];
      readonly kind: "proposal";
      readonly narration?: readonly string[];
      readonly proposal: TProposal;
      readonly rejectedLines?: readonly RejectedScriptLine[];
    }
  | {
      readonly answer: string;
      readonly companions?: readonly CompanionArtifactDraft[];
      readonly kind: "answer";
      readonly narration?: readonly string[];
      readonly rejectedLines?: readonly RejectedScriptLine[];
    }
  | {
      readonly code: string;
      readonly kind: "failed";
      readonly message: string;
      readonly rejectedLines?: readonly RejectedScriptLine[];
    };

export interface CommandSubmitRequest<TProposal> {
  readonly base: ProposalBase;
  readonly buildProposal: (
    text: string,
    context: { readonly base: ProposalBase; readonly readOnly: boolean }
  ) => CommandBuildResult<TProposal> | Promise<CommandBuildResult<TProposal>>;
  readonly onAccept?: (proposal: TProposal) => void | Promise<void>;
  readonly parseLiveNarration?: (text: string) => readonly string[];
  readonly prompt: string;
  readonly readOnly?: boolean;
  readonly transport: CommandTransport;
}

export type CommandAcceptResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type CommandAcceptHandler<TProposal> = (
  proposal: TProposal,
  base: ProposalBase
) => CommandAcceptResult | Promise<CommandAcceptResult>;

export interface CommandFailOptions {
  readonly openPlane?: boolean;
  readonly prompt?: string;
  readonly scopeLabel?: string;
}

export interface CommandStoreOptions {
  readonly artifacts?: Pick<ArtifactEntryClient, "create">;
  readonly gateway: ModuleGatewayClient;
}

export interface CommandStore<TProposal> {
  accept(apply?: CommandAcceptHandler<TProposal>): Promise<boolean>;
  cancel(): Promise<void>;
  createCompanion(
    target: number | string
  ): Promise<CompanionCreationState | null>;
  discard(): void;
  dispose(): void;
  fail(code: string, message?: string, options?: CommandFailOptions): void;
  getSnapshot(): CommandState<TProposal>;
  isBusyOrUndecided(): boolean;
  markStale(reason?: string): void;
  markStaleIfChanged(current: ProposalBaseSnapshot): void;
  rerun(
    buildRequest: () =>
      | CommandSubmitRequest<TProposal>
      | null
      | Promise<CommandSubmitRequest<TProposal> | null>
  ): Promise<void>;
  retry(): Promise<void>;
  setPlaneOpen(open: boolean): void;
  submit(request: CommandSubmitRequest<TProposal>): Promise<void>;
  subscribe(listener: () => void): () => void;
  updateCompanion(
    target: number | string,
    patch: { readonly name?: string }
  ): void;
  updateProposal(updater: (proposal: TProposal) => TProposal): void;
}

export function formatCommandError(
  code: string,
  fallbackMessage?: string
): string {
  switch (code) {
    case "unauthorized":
      return "Works didn't allow this capability";
    case "capacity-exceeded":
      return "Request exceeded this module's approved token budget";
    case "provider-failure":
      return "No host AI model is configured in Works Settings";
    case "cancelled":
      return "Command cancelled";
    case "read-only":
      return "This artifact is read-only. Draft edits are disabled.";
    default:
      return fallbackMessage && fallbackMessage.trim().length > 0
        ? fallbackMessage
        : code;
  }
}

export function idleCommandState<TProposal>(
  planeOpen = false
): CommandState<TProposal> {
  return {
    answer: null,
    base: null,
    companions: [],
    error: null,
    execution: null,
    model: null,
    narration: [],
    phase: "idle",
    planeOpen,
    prompt: "",
    proposal: null,
    provider: null,
    readOnly: false,
    rejectedLines: [],
    request: null,
    scopeLabel: "",
    status: "idle",
    steps: [],
    streamText: "",
    transport: null,
    usage: null,
  };
}
