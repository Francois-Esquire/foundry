import type { BoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useCallback, useState } from "react";
import { defineStories, story } from "textbook-sh";
import { ink } from "../ops/ink";
import { renderResponsive } from "../responsive-frame";
import { Lab } from "./lab";
import { trials } from "./trials";

interface ExperimentsHarnessProps {
  readonly fixedWidth?: number;
  readonly initialCase?: number;
  readonly initialTrial?: number;
}

function ExperimentsHarness({
  fixedWidth,
  initialCase = 0,
  initialTrial = 0,
}: ExperimentsHarnessProps) {
  const [measuredWidth, setMeasuredWidth] = useState(80);
  const measure = useCallback(function measureLab(this: BoxRenderable) {
    setMeasuredWidth(this.width);
  }, []);
  const [index, setIndex] = useState(initialTrial);
  const [caseIndex, setCaseIndex] = useState(initialCase);
  const selectTrial = useCallback((next: number) => {
    setIndex(next);
    setCaseIndex(0);
  }, []);

  useKeyboard((key) => {
    if (key.ctrl || key.meta) {
      return;
    }
    if (key.name === "up") {
      selectTrial((index - 1 + trials.length) % trials.length);
    } else if (key.name === "down") {
      selectTrial((index + 1) % trials.length);
    } else if (key.name === "left") {
      setCaseIndex((current) => (current + 5) % 6);
    } else if (key.name === "right") {
      setCaseIndex((current) => (current + 1) % 6);
    }
  });

  const frameWidth = fixedWidth ?? measuredWidth;
  const padding = frameWidth >= 80 ? 3 : 1;
  const contentWidth = Math.max(28, frameWidth - padding * 2);

  return (
    <box
      backgroundColor={ink.base}
      flexDirection="column"
      height="100%"
      onSizeChange={measure}
      paddingX={padding}
      paddingY={1}
      width={fixedWidth ?? "100%"}
    >
      <Lab
        caseIndex={caseIndex}
        experiments={trials}
        index={index}
        select={selectTrial}
        width={contentWidth}
      />
      <box flexShrink={0} marginTop={1}>
        <text fg={ink.muted}>↑↓ experiment · ←→ inspect saved case</text>
      </box>
    </box>
  );
}

function renderLab(props: ExperimentsHarnessProps = {}) {
  return (renderer: Parameters<typeof renderResponsive>[0]) =>
    renderResponsive(renderer, <ExperimentsHarness {...props} />);
}

export default defineStories({
  component: "Lab",
  description:
    "Workflow A/B replay lab: compare a candidate policy against 6 saved cases before shadow testing. Simulated data.",
  title: "Next/Experiments",
});

export const ReplayLab = story({
  description:
    "Candidate policy ready for shadow testing (Release notes). Use ↑↓ to switch experiments and ←→ to inspect each saved case.",
  name: "Replay lab",
  render: renderLab({ initialCase: 0, initialTrial: 0 }),
});

export const RejectedPolicy = story({
  description:
    "Candidate policy rejected after introducing wrong results on saved locale exceptions (Locale fallback).",
  name: "Rejected policy",
  render: renderLab({ initialCase: 2, initialTrial: 2 }),
});

export const ReplayLabNarrow = story({
  description:
    "Compact 48-column replay lab verifying dense step spacing and table readability.",
  name: "Narrow",
  render: renderLab({ fixedWidth: 48, initialCase: 1, initialTrial: 1 }),
});
