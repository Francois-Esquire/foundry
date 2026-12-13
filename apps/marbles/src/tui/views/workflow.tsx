import { StepMessage, StepValue } from "~/components/blocks/workflow/message";
import { WorkflowMap } from "~/components/blocks/workflow/run-map";
import { StepThread } from "~/components/blocks/workflow/step";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import {
  pendingRequests,
  signal,
  type workflowModel,
} from "../state/control-room/workflow";
import { runSelection, selectionKey } from "../state/dashboard-model";
import { type InspectorModel, inspectorSubject } from "../state/inspector";
import { Inspector, LiveRunStream } from "./inspector";

export function WorkflowView({
  inspector,
  model,
  height,
  width,
}: {
  readonly inspector: InspectorModel;
  readonly model: ReturnType<typeof workflowModel>;
  readonly height: number;
  readonly width: number;
}) {
  const { snapshot, selection, resolved, onInspect } = inspector;
  const subject = inspectorSubject(snapshot, resolved);
  if (subject.kind !== "run" || !selection || inspector.tab !== "overview") {
    return <Inspector {...inspector} />;
  }
  const step = subject.path.at(-1);
  if (!step) {
    return (
      <WorkflowMap {...model} height={height} open={onInspect} width={width} />
    );
  }
  const { run } = subject;
  const key = selectionKey(selection);
  const index = model.steps.findIndex((row) => row.key === key);
  const radius = Math.max(0, Math.min(3, Math.floor((width - 16) / 32)));
  const request =
    resolved.kind === "run"
      ? pendingRequests(snapshot, resolved)[0]
      : undefined;
  const { mark, label, color } = signal(step);
  const live = subject.work;
  const active = step.status === "running";
  const showStream =
    subject.stream.local &&
    inspector.stream &&
    (active ||
      step.status === "paused" ||
      step.status === "complete" ||
      step.status === "failed");
  return (
    <StepThread
      activeKey={key}
      back={runSelection(run)}
      compact={height < 18 || width < 64}
      detail={subject.path.map((item) => item.name).join(" / ")}
      focused={inspector.active}
      key={key}
      nodes={model.steps.slice(Math.max(0, index - radius), index + radius + 1)}
      open={onInspect}
      request={request ? request.title : undefined}
      status={`${mark} ${label}  ${step.elapsed ?? ""}`}
      title={`${run.name} · ${run.id}`}
      tone={color}
    >
      {step.input !== undefined && (
        <StepValue title="Input" value={step.input} />
      )}
      {live.map((work) => (
        <StepMessage
          key={work.id}
          mark={work.kind === "agent" ? "◉" : "▸"}
          title={`${work.kind === "agent" ? "Agent" : "Command"} · ${work.label}`}
          tone={work.attention ? "warning" : "accent"}
        >
          <Text fg={theme.colors.mutedForeground} wrapMode="word">
            {work.hint}
          </Text>
        </StepMessage>
      ))}
      {step.error && (
        <StepMessage mark="×" title="Failed" tone="error">
          <Text>{step.error}</Text>
        </StepMessage>
      )}
      {step.status === "queued" && (
        <StepMessage mark="○" title="Queued" tone="mutedForeground">
          <Text>Waiting to start.</Text>
        </StepMessage>
      )}
      {showStream && (
        <StepMessage
          title={active ? "Live thread" : "Thread"}
          tone={active ? "accent" : "info"}
        >
          <LiveRunStream
            history
            media={inspector.media}
            source={inspector.stream}
            target={subject.stream}
            toolOutputs={inspector.toolOutputs}
          />
        </StepMessage>
      )}
      {step.result !== undefined && (
        <StepValue title="Result" value={step.result} />
      )}
      {run.workspace && (
        <Text>
          Switch to {run.workspace.name} to stream or control this step.
        </Text>
      )}
    </StepThread>
  );
}
