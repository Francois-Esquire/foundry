import { defineStories, story } from "textbook-sh";
import { StepMessage, StepValue } from "~/components/blocks/workflow/message";
import { StepThread } from "~/components/blocks/workflow/step";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import { workflowModel } from "~/tui/state/control-room/workflow";
import { runSelection } from "~/tui/state/dashboard-model";
import { controlSnapshot as snapshot } from "../../fixtures/control-room";
import { ignore, renderFrame } from "../../frame";

export default defineStories({
  component: "StepThread, StepMessage, StepValue",
  description:
    "Workflow step thread shell with sibling navigation, messages, and inline JSON previews.",
  title: "Blocks/Step Thread",
});

const [run] = snapshot.runs;
if (!run) {
  throw new Error("Missing run fixture");
}

const model = workflowModel(run);
const activeStep = model.selected ?? model.steps[0];
if (!activeStep) {
  throw new Error("Missing step fixture");
}

const longOutput = Array.from(
  { length: 12 },
  (_, index) => `Line ${index + 1}: updated CLI documentation section.`
).join("\n");

export const Thread = story({
  description:
    "Full step thread with sibling step strip, input preview, live agent work, and stream message.",
  name: "Step thread",
  render: (renderer) =>
    renderFrame(
      renderer,
      <StepThread
        activeKey={activeStep.key}
        back={runSelection(run)}
        compact={false}
        detail="Update documentation / Write changes"
        focused
        nodes={model.steps}
        open={ignore}
        request="Merge the docs update?"
        status="◉ running  18s"
        title={`${run.name} · ${run.id}`}
        tone="accent"
      >
        <StepValue
          title="Input"
          value={{ files: ["docs/cli.md"], target: "cli" }}
        />
        <StepMessage
          mark="◉"
          title="Agent · Documentation writer"
          tone="accent"
        >
          <Text fg={theme.colors.mutedForeground} wrapMode="word">
            claude-code · session-write
          </Text>
        </StepMessage>
        <StepMessage title="Live thread" tone="accent">
          <Text wrapMode="word">
            Reading docs/cli.md{"\n"}Found 4 flags without descriptions.{"\n"}
            Writing the flags table.
          </Text>
        </StepMessage>
      </StepThread>,
      { height: 24, padded: false, width: 92 }
    ),
});

export const Compact = story({
  description: "Compact step thread omitting the sibling step strip.",
  name: "Step thread · compact",
  render: (renderer) =>
    renderFrame(
      renderer,
      <StepThread
        activeKey={activeStep.key}
        back={runSelection(run)}
        compact
        detail="Update documentation / Write changes"
        focused
        nodes={model.steps}
        open={ignore}
        status="◉ running  18s"
        title={`${run.name} · ${run.id}`}
        tone="accent"
      >
        <StepMessage title="Live thread" tone="accent">
          <Text wrapMode="word">Writing the flags table.</Text>
        </StepMessage>
      </StepThread>,
      { height: 12, padded: false, width: 58 }
    ),
});

export const Messages = story({
  description: "StepMessage variants for info, error, and queued states.",
  name: "StepMessage",
  render: (renderer) =>
    renderFrame(
      renderer,
      <box gap={0}>
        <StepMessage mark="●" title="Thread" tone="info">
          <Text wrapMode="word">Checked 14 documentation pages.</Text>
        </StepMessage>
        <StepMessage mark="×" title="Failed" tone="error">
          <Text wrapMode="word">Exit code 1 while validating links.</Text>
        </StepMessage>
        <StepMessage mark="○" title="Queued" tone="mutedForeground">
          <Text wrapMode="word">Waiting to start.</Text>
        </StepMessage>
      </box>,
      { height: 14, width: 68 }
    ),
});

export const Values = story({
  description: "Short JSON input and truncated multi-line result preview.",
  name: "StepValue",
  render: (renderer) =>
    renderFrame(
      renderer,
      <box gap={0}>
        <StepValue
          title="Input"
          value={{ dryRun: false, paths: ["docs/cli.md"] }}
        />
        <StepValue title="Result" value={longOutput} />
      </box>,
      { height: 16, width: 72 }
    ),
});
