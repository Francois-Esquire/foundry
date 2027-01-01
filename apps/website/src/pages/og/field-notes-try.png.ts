import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: "/art/clock.svg",
      badge: "Field Notes",
      domain: "foundry.sh/field-notes/try",
      headline: "Practical workflows",
      italicLine: "from Field Notes.",
      kicker: "Things to try",
      subtitle:
        "Hands-on exercises for checks, skills, sandboxes, reviews, and approval gates.",
    })
  );
