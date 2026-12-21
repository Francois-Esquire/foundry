import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { blockMouse } from "~/components/ui/dialog";
import { KeyValue } from "~/components/ui/key-value";
import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import { errorMessage } from "~/tui/hooks/use-async-action";
import { contextKey, type WizardContext } from "~/wizard/context";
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
import { envSecrets, redact } from "~/wizard/redact";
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

type Decision = "approve" | "open";

const NO_EFFECTS: WizardEffects = {};
const NO_SECRETS: readonly string[] = [];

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

function decisionOf(
  proposal: WizardProposal | undefined,
  effects: WizardEffects
): Decision | undefined {
  if (proposal === undefined || !canApply(proposal, effects)) {
    return undefined;
  }
  return requiresApproval(proposal) ? "approve" : "open";
}

function decisionFor(
  key: string,
  proposal: WizardProposal | undefined,
  effects: WizardEffects
): Decision | undefined {
  const decision = decisionOf(proposal, effects);
  const pressed =
    decision === "approve" ? key === "y" : key === "return" || key === "enter";
  return pressed ? decision : undefined;
}

function hintFor(
  proposals: readonly WizardProposal[],
  selected: WizardProposal | undefined,
  effects: WizardEffects
): string {
  const decision = decisionOf(selected, effects);
  return [
    proposals.length > 1 ? "↑↓ choose" : undefined,
    decision === "approve" ? "y approve" : undefined,
    decision === "open" ? "Enter open" : undefined,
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
        action.steps.map((step, index) => (
          <Text key={`${index}:${step}`} wrapMode="word">{`· ${step}`}</Text>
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
    setKnowledge(undefined);
    source?.load().then(
      (loaded) => {
        if (live) {
          setKnowledge(loaded);
        }
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [source]);
  return knowledge;
}

function useOutcomes(
  effects: WizardEffects,
  secrets: readonly string[]
): {
  readonly apply: (proposal: WizardProposal, approved: boolean) => void;
  readonly outcomes: ReadonlyMap<string, Outcome>;
} {
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(
    () => new Map()
  );
  const controller = useRef<AbortController>(null);
  useEffect(() => {
    const own = new AbortController();
    controller.current = own;
    return () => own.abort();
  }, []);
  const apply = useCallback(
    (proposal: WizardProposal, approved: boolean) => {
      const signal = controller.current?.signal;
      const record = (outcome: Outcome) => {
        if (!signal?.aborted) {
          setOutcomes((current) => new Map(current).set(proposal.id, outcome));
        }
      };
      record({ message: "Working…", state: "running" });
      applyProposal(
        proposal,
        effects,
        approved ? approve(proposal) : undefined,
        signal
      ).then(
        (message) =>
          record({ message: redact(message, secrets), state: "applied" }),
        (error: unknown) =>
          record({
            message: redact(errorMessage(error), secrets),
            state: "failed",
          })
      );
    },
    [effects, secrets]
  );
  return { apply, outcomes };
}

function WizardBody({
  active,
  context,
  effects,
  knowledge: source,
  onClose,
  secrets,
}: Required<Omit<WizardViewProps, "knowledge">> & {
  readonly knowledge: WizardKnowledgeSource | undefined;
}) {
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
  const { apply, outcomes } = useOutcomes(effects, secrets);
  const found =
    chosen === undefined
      ? 0
      : proposals.findIndex((proposal) => proposal.id === chosen);
  const index = Math.max(0, found);
  const selected = proposals[index];
  const confirmed = found === -1 ? undefined : selected;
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
  useKeyboard((key) => {
    if (!active) {
      return;
    }
    if (key.name === "escape") {
      key.preventDefault();
      onClose();
      return;
    }
    if (busy || key.ctrl || key.meta || key.super) {
      return;
    }
    const step = STEPS[key.name];
    if (step !== undefined) {
      key.preventDefault();
      move(step);
      return;
    }
    const decision = decisionFor(key.name, confirmed, effects);
    if (confirmed && decision) {
      key.preventDefault();
      setChosen(confirmed.id);
      apply(confirmed, decision === "approve");
    }
  });
  const facts = report.observed.map((fact) => ({
    key: fact.label,
    value: fact.value,
    wholeWords: true,
  }));
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.colors.accent}>
        <strong>{`✦ ${report.title}`}</strong>
      </text>
      <Section title="Observed">
        <KeyValue items={facts} separator="·" />
      </Section>
      {report.inferred.length > 0 && (
        <Section title="Inferred · not verified">
          {report.inferred.map((finding, position) => (
            <Text
              key={`${position}:${finding}`}
              wrapMode="word"
            >{`· ${finding}`}</Text>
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
        {hintFor(proposals, confirmed, effects)}
      </text>
    </box>
  );
}

export function WizardView({
  active = true,
  context,
  effects = NO_EFFECTS,
  knowledge,
  onClose,
  secrets = NO_SECRETS,
}: WizardViewProps) {
  const merged = useMemo(() => [...secrets, ...envSecrets()], [secrets]);
  return (
    <WizardBody
      active={active}
      context={context}
      effects={effects}
      key={contextKey(context)}
      knowledge={knowledge}
      onClose={onClose}
      secrets={merged}
    />
  );
}

export function WizardOverlay(props: WizardViewProps) {
  const content = useRef<ScrollBoxRenderable>(null);
  useLayoutEffect(() => {
    content.current?.focus();
  }, []);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Modal backdrop blocks mouse events; WizardView handles the keyboard.
    <box
      alignItems="center"
      backgroundColor={`${theme.colors.background}e6`}
      height="100%"
      justifyContent="center"
      left={0}
      onMouseDown={blockMouse}
      onMouseScroll={blockMouse}
      position="absolute"
      top={0}
      width="100%"
      zIndex={100}
    >
      <box
        backgroundColor={theme.colors.background}
        border
        borderColor={theme.border.color}
        borderStyle={theme.border.style}
        flexDirection="column"
        maxHeight="90%"
        paddingX={1}
        width="80%"
      >
        <scrollbox flexGrow={1} ref={content} scrollX={false}>
          <WizardView {...props} />
        </scrollbox>
      </box>
    </box>
  );
}
