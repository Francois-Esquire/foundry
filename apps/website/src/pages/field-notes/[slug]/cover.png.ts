import type { APIRoute } from "astro";
import sharp from "sharp";
import { type Note, publishedNotes, xml } from "../../../notes";

export async function getStaticPaths() {
  return (await publishedNotes()).map((note) => ({
    params: { slug: note.id },
    props: { note },
  }));
}

export const GET: APIRoute<{ note: Note }> = async ({ props: { note } }) => {
  const { title, subtitle, illustration, panorama } = note.data;
  const lines: string[] = [];
  for (const word of title.split(" ")) {
    const last = lines.at(-1);
    if (last && last.length + word.length < 36) {
      lines[lines.length - 1] = `${last} ${word}`;
    } else {
      lines.push(word);
    }
  }
  if (subtitle) {
    lines.push(subtitle);
  }
  const size = Math.min(
    80,
    310 / lines.length,
    ...lines.map((line) => 1950 / line.length)
  );
  const text = lines
    .map(
      (line, i) =>
        `<text x="600" y="${235 + (i - (lines.length - 1) / 2) * size * 1.08}" font-size="${size}" font-style="${subtitle && i === lines.length - 1 ? "italic" : "normal"}">${xml(line)}</text>`
    )
    .join("");
  const card =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <rect width="1200" height="630" fill="#f4f1ea"/>
  <g fill="#1c1a17" text-anchor="middle" font-family="serif">
    <text x="600" y="65" font-size="28">Foundry &#183; Field Notes</text>
    ${text}
  </g></svg>`);
  const art = await sharp(`public${panorama ?? illustration}`)
    .resize(1200, 260, { fit: "inside" })
    .png()
    .toBuffer();
  const cover = await sharp(card)
    .composite([{ gravity: "south", input: art }])
    .png()
    .toBuffer();
  return new Response(new Uint8Array(cover), {
    headers: { "Content-Type": "image/png" },
  });
};
