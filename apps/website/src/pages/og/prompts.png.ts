import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: "/art/telephone.svg",
      domain: "foundry.sh/prompts",
      headline: "One prompt,",
      italicLine: "every coding harness.",
      kicker: "Prompts",
      subtitle:
        "Write skills, files, and agent references once in TypeScript across coding dialects.",
    })
  );
