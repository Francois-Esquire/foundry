import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: "/art/blocks.svg",
      domain: "foundry.sh/tools",
      headline: "Composable TypeScript",
      italicLine: "primitives for agents.",
      kicker: "Tools & Libraries",
      subtitle:
        "Workflows, sessions, prompts, sandboxes, and approvals that power Marbles and Works.",
    })
  );
