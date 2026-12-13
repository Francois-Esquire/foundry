import type { CliRenderer } from "@opentui/core";
import type { ReactNode } from "react";
import { theme } from "~/components/ui/theme";
import { renderReactStory } from "../render-react-story";

export interface ResponsiveFrameOptions {
  readonly padded?: boolean;
}

/**
 * Fills 100% of the Textbook viewport so stories resize live with the canvas
 * instead of being pinned to a static width/height box.
 */
export function renderResponsive(
  renderer: CliRenderer,
  content: ReactNode,
  options: ResponsiveFrameOptions = {}
) {
  const { padded = false } = options;
  return renderReactStory(
    renderer,
    <box
      backgroundColor={theme.colors.background}
      flexDirection="column"
      height="100%"
      padding={padded ? 1 : 0}
      width="100%"
    >
      {content}
    </box>
  );
}
