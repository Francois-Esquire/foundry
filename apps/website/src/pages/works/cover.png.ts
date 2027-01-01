import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";
import { worksArt } from "../../site";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: worksArt.src,
      badge: "Research",
      domain: "foundry.sh/works",
      headline: "Software your team",
      italicLine: "can change.",
      kicker: "Works",
      subtitle:
        "Build desktop apps with AI, edit their source, and try each version in a sandbox.",
    })
  );
