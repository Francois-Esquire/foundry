import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: "/art/marbles.svg",
      badge: "Open-Source Toolkit",
      domain: "foundry.sh",
      headline: "Local tools",
      italicLine: "for AI work.",
      subtitle:
        "Open-source TypeScript workflows, portable prompts, and local research tools.",
    })
  );
