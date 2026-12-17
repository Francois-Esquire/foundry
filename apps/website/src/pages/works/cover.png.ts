import { fileURLToPath } from "node:url";
import type { APIRoute } from "astro";
import sharp from "sharp";
import { worksArt } from "../../site";

export const GET: APIRoute = async () => {
  const card =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
    <rect width="1200" height="630" fill="#f4f1ea"/>
    <g fill="#1c1a17" font-family="Baskerville, Georgia, serif">
      <text x="78" y="126" font-size="38">Foundry</text>
      <text x="72" y="316" font-size="152" letter-spacing="-5">Works</text>
      <text x="78" y="414" font-size="55">Software your team</text>
      <text x="78" y="477" font-size="55" font-style="italic">can change.</text>
    </g>
  </svg>`);
  const illustration = await sharp(
    fileURLToPath(new URL(`../../../public${worksArt.src}`, import.meta.url))
  )
    .resize(636, 424)
    .png()
    .toBuffer();
  const cover = await sharp(card)
    .composite([{ gravity: "east", input: illustration }])
    .png()
    .toBuffer();
  return new Response(new Uint8Array(cover), {
    headers: { "Content-Type": "image/png" },
  });
};
