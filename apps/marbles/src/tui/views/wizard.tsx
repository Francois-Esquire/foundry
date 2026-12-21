import { useKeyboard } from "@opentui/react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import { errorMessage } from "~/tui/hooks/use-async-action";
import type { WizardContext } from "~/wizard/context";
import { diagnose } from "~/wizard/diagnose";
import type {
  WizardKnowledge,
  WizardKnowledgeSource,
} from "~/wizard/knowledge";
import {
  applyProposal,
  approve,
  canApply,
  requiresApproval,
  type WizardEffects,
} from "~/wizard/proposals";
import { redact, secretValues } from "~/wizard/redact";
import type { WizardProposal } from "~/wizard/report";

export interface WizardViewProps {
  readonly active?: boolean;
  readonly context: WizardContext;
  readonly effects?: WizardEffects;
  readonly knowledge?: WizardKnowledgeSource;
  readonly onClose: () => void;
  readonly secrets?: readonly string[];
}

interface Outcome {
  readonly message: string;
  readonly state: "applied" | "failed" | "running";
}

const NO_EFFECTS: WizardEffects = {};
const ENV_SECRETS = secretValues(process.env);

function visible(
  proposals: readonly WizardProposal[],
  effects: WizardEffects
): readonly WizardProposal[] {
  return proposals.filter(
    (proposal) =>
      proposal.action.kind === "manual" || canApply(proposal, effects)
  );
}

function tagFor(proposal: WizardProposal): string {
  if (proposal.action.kind === "manual") {
    return "manual";
  }
  return requiresApproval(proposal) ? "y · approve" : "Enter";
}

const STEPS: Readonly<Record<string, number>> = {
  down: 1,
  j: 1,
  k: -1,
  up: -1,
};

function decisionFor(
  key: string,
  proposal: WizardProposal,
  effects: WizardEffects
): "approve" | "open" | undefined {
  if (key === "y" && requiresApproval(proposal)) {
    return "approve";
  }
  const opens =
    (key === "return" || key === "enter") &&
    !requiresApproval(proposal) &&
    canApply(proposal, effects);
  return opens ? "open" : undefined;
}

function hintFor(
  proposals: readonly WizardProposal[],
  effects: WizardEffects
): string {
  const approvable = proposals.some(requiresApproval);
  const openable = proposals.some(
    (proposal) => !requiresApproval(proposal) && canApply(proposal, effects)
  );
  return [
    proposals.length > 1 ? "↑↓ choose" : undefined,
    approvable ? "y approve" : undefined,
    openable ? "Enter open" : undefined,
    "Esc dismiss",
  ]
    .filter(Boolean)
    .join(" · ");
}

function Section({
  children,
  title,
}: {
  readonly children: ReactNode;
  readonly title: string;
}) {
  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={theme.colors.primary}>
        <strong>{title}</strong>
      </text>
      {children}
    </box>
  );
}

function ProposalDetail({
  outcome,
  proposal,
}: {
  readonly outcome: Outcome | undefined;
  readonly proposal: WizardProposal;
}) {
  const { action } = proposal;
  return (
    <box flexDirection="column" paddingLeft={2}>
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        {proposal.explanation}
      </text>
      {action.kind === "manual" &&
        action.steps.map((step) => (
          <Text key={step} wrapMode="word">{`· ${step}`}</Text>
        ))}
      {outcome !== undefined && (
        <text
          fg={
            outcome.state === "failed"
              ? theme.colors.error
              : theme.colors.foreground
          }
          wrapMode="word"
        >
          {action.kind === "ask-agent" && outcome.state === "applied"
            ? `Agent suggestion (inferred, not verified):\n${outcome.message}`
            : outcome.message}
        </text>
      )}
    </box>
  );
}

function useKnowledge(
  source: WizardKnowledgeSource | undefined
): WizardKnowledge | undefined {
  const [knowledge, setKnowledge] = useState<WizardKnowledge>();
  useEffect(() => {
    let live = true;
    source
      ?.load()
      .then((loaded) => {
        if (live) {
          setKnowledge(loaded);
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [source]);
  return knowledge;
}

export function WizardView({
  active = true,
  context,
  effects = NO_EFFECTS,
  knowledge: source,
  onClose,
  secrets = ENV_SECRETS,
}: WizardViewProps) {
  const knowledge = useKnowledge(source);
  const report = useMemo(
    () =>
      diagnose(context, {
        secrets,
        ...(knowledge === undefined ? {} : { knowledge }),
      }),
    [context, knowledge, secrets]
  );
  const proposals = visible(report.proposals, effects);
  const [chosen, setChosen] = useState<string>();
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(
    () => new Map()
  );
  const index =
    chosen === undefined
      ? 0
      : proposals.findIndex((proposal) => proposal.id === chosen);
  const selected = index === -1 ? undefined : proposals[index];
  const move = (step: number) =>
    setChosen(
      proposals[Math.min(proposals.length - 1, Math.max(0, index + step))]?.id
    );
  const settled = [...outcomes].filter(
    ([id]) => !proposals.some((proposal) => proposal.id === id)
  );
  const busy = [...outcomes.values()].some(
    (outcome) => outcome.state === "running"
  );
  const record = useCallback(
    (id: string, outcome: Outcome) =>
      setOutcomes((current) => new Map(current).set(id, outcome)),
    []
  );
  const apply = useCallback(
    (proposal: WizardProposal, approved: boolean) => {
      record(proposal.id, { message: "Working…", state: "running" });
      applyProposal(
        proposal,
        effects,
        approved ? approve(proposal) : undefined
      ).then(
        (message) =>
          record(proposal.id, {
            message: redact(message, secrets),
            state: "applied",
          }),
        (error: unknown) =>
          record(proposal.id, {
            message: redact(errorMessage(error), secrets),
            state: "failed",
          })
      );
    },
    [effects, record, secrets]
  );
  useKeyboard((key) => {
    if (!active) {
      return;
    }
    if (key.name === "escape") {
      onClose();
      return;
    }
    if (busy) {
      return;
    }
    const step = STEPS[key.name];
    if (step !== undefined) {
      move(step);
      return;
    }
    const decision = selected && decisionFor(key.name, selected, effects);
    if (selected && decision) {
      apply(selected, decision === "approve");
    }
  });
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.colors.accent}>
        <strong>{`✦ ${report.title}`}</strong>
      </text>
      <Section title="Observed">
        {report.observed.map((fact) => (
          <text key={`${fact.label}:${fact.value}`} wrapMode="word">
            <span fg={theme.colors.mutedForeground}>{`${fact.label} · `}</span>
            {fact.value}
          </text>
        ))}
      </Section>
      {report.inferred.length > 0 && (
        <Section title="Inferred · not verified">
          {report.inferred.map((finding) => (
            <Text key={finding} wrapMode="word">{`· ${finding}`}</Text>
          ))}
        </Section>
      )}
      {report.guide.length > 0 && (
        <Section title="From the Marbles docs">
          <Text wrapMode="word">{report.guide.join("\n\n")}</Text>
        </Section>
      )}
      {proposals.length > 0 && (
        <Section title="Proposals">
          {proposals.map((proposal) => (
            <box flexDirection="column" key={proposal.id}>
              <SelectableRow
                id={`wizard:${proposal.id}`}
                onSelect={setChosen}
                selected={proposal === selected}
                value={proposal.id}
              >
                <Text flexGrow={1} wrapMode="word">
                  {proposal.title}
                </Text>
                <text fg={theme.colors.mutedForeground} flexShrink={0}>
                  {tagFor(proposal)}
                </text>
              </SelectableRow>
              {proposal === selected && (
                <ProposalDetail
                  outcome={outcomes.get(proposal.id)}
                  proposal={proposal}
                />
              )}
            </box>
          ))}
        </Section>
      )}
      {settled.length > 0 && (
        <Section title="Done">
          {settled.map(([id, outcome]) => (
            <Text key={id} wrapMode="word">{`· ${outcome.message}`}</Text>
          ))}
        </Section>
      )}
      <text fg={theme.colors.mutedForeground}>
        {hintFor(proposals, effects)}
      </text>
    </box>
  );
}

export function WizardOverlay(props: WizardViewProps) {
  return (
    <box
      alignItems="center"
      height="100%"
      justifyContent="center"
      left={0}
      position="absolute"
      top={0}
      width="100%"
      zIndex={100}
    >
      <box
        backgroundColor={theme.colors.background}
        border
        borderColor={theme.border.color}
        flexDirection="column"
        maxHeight="90%"
        paddingX={1}
        width="80%"
      >
        <scrollbox flexGrow={1} scrollX={false}>
          <WizardView {...props} />
        </scrollbox>
      </box>
    </box>
  );
}
