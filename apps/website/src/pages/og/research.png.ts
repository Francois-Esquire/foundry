import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: "/art/glider.webp",
      domain: "foundry.sh/research",
      headline: "Sandboxed apps and",
      italicLine: "codebase maps.",
      kicker: "Foundry Research",
      subtitle:
        "Explore Works for editable desktop apps and Spyglass for TypeScript workspace maps.",
    })
  );
