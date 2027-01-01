import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: "/art/type-case.svg",
      badge: "Field Notes",
      domain: "foundry.sh/field-notes/topics",
      headline: "Topics, chapters,",
      italicLine: "and ranch words.",
      kicker: "Field Notes Index",
      subtitle:
        "Every engineering habit, glossary term, and chapter organized by subject.",
    })
  );
