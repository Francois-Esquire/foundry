import type { CliRenderer } from "@opentui/core";
import type { ReactNode } from "react";
import { theme } from "~/components/ui/theme";
import { renderReactStory } from "../render-react-story";

interface ResponsiveFrameOptions {
  readonly padded?: boolean;
}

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
