import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

const articles = defineCollection({
  loader: glob({ base: "./src/content/articles", pattern: "*/index.mdx" }),
  schema: z.object({
    author: z.string(),
    chapter: z.number().int().positive(),
    description: z.string(),
    draft: z.boolean().default(false),
    exercise: z.string().min(1),
    illustration: z.string(),
    margin: z.string().min(1).optional(),
    panorama: z.string().optional(),
    published: z.coerce.date(),
    shortTitle: z.string().optional(),
    stage: z.enum([
      "Independence",
      "Judgment",
      "Composition",
      "Autonomy",
      "Stewardship",
      "Coordination",
      "Continuity",
    ]),
    subtitle: z.string().optional(),
    title: z.string(),
    topics: z.array(z.string().min(1)).min(1),
  }),
});

export const collections = { articles };
