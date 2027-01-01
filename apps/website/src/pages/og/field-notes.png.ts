import type { APIRoute } from "astro";
import { pngResponse, renderSplitCard } from "../../lib/og";

export const GET: APIRoute = async () =>
  pngResponse(
    await renderSplitCard({
      art: "/art/notebook.svg",
      badge: "Handbook",
      domain: "foundry.sh/field-notes",
      headline: "Essays on working",
      italicLine: "with coding agents.",
      kicker: "Field Notes",
      subtitle:
        "A practical handbook for running local coding agents without lowering your standards.",
    })
  );
