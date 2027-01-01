import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";
import { spyglassArt } from "../../site";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: spyglassArt.src,
      badge: "Research",
      domain: "foundry.sh/spyglass",
      headline: "Explore a map",
      italicLine: "of your codebase.",
      kicker: "Spyglass",
      subtitle:
        "Turn a TypeScript workspace into islands of packages, files, and import trails.",
    })
  );
