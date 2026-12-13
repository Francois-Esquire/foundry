import type { BoxRenderable } from "@opentui/core";
import { useCallback, useState } from "react";
import { defineStories, story } from "textbook-sh";
import { ink } from "../control/ink";
import { renderResponsive } from "../responsive-frame";
import { ActivityFeed } from "./activity-feed";
import { useFeed } from "./use-feed";

function Harness() {
  const [width, setWidth] = useState(76);
  const measure = useCallback(function measureFeed(this: BoxRenderable) {
    setWidth(this.width);
  }, []);
  const feed = useFeed(true, "all", ["recovery"]);
  return (
    <box
      alignItems="center"
      backgroundColor={ink.base}
      height="100%"
      paddingX={1}
      paddingY={1}
      width="100%"
    >
      <box height="100%" maxWidth={88} onSizeChange={measure} width="100%">
        <ActivityFeed {...feed.props} width={width} />
      </box>
    </box>
  );
}

export default defineStories({
  component: "ActivityFeed",
  description:
    "A threaded feed for Control. All events and actions are simulated.",
  title: "Next/Activity feed",
});
export const Thread = story({
  description:
    "Scroll or use ↑↓ to focus, ←→ to filter, Enter to open or fold. Use 1 or 2 inside a request. Press n to queue up to three updates, g to show them, m to mark all read.",
  name: "Thread",
  render: (renderer) => renderResponsive(renderer, <Harness />),
});
