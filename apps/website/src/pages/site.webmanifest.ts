import type { APIRoute } from "astro";

export const GET: APIRoute = () =>
  new Response(
    JSON.stringify(
      {
        background_color: "#f4f1ea",
        display: "standalone",
        icons: [
          {
            sizes: "512x512",
            src: "/foundry.png",
            type: "image/png",
          },
          {
            sizes: "180x180",
            src: "/apple-touch-icon.png",
            type: "image/png",
          },
        ],
        name: "Foundry",
        short_name: "Foundry",
        start_url: "/",
        theme_color: "#f4f1ea",
      },
      null,
      2
    ),
    {
      headers: { "Content-Type": "application/manifest+json; charset=utf-8" },
    }
  );
