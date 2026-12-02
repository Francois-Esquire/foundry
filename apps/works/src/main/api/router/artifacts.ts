import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { base, refusals, requires } from "../context";

const artifacts = base.use(requires(["artifacts"])).use(refusals);

const cursorSchema = z.object({
  createdAt: z.number().int(),
  id: z.string().min(1),
});

export const artifactsRouter = {
  archive: artifacts
    .input(z.object({ id: z.string().min(1) }))
    .handler(({ context, input }) => context.artifacts.archive(input.id)),
  create: artifacts
    .input(
      z.object({
        description: z.string().max(4000).optional(),
        filename: z.string().trim().min(1).max(255).optional(),
        mime: z.string().trim().min(1).max(160),
        name: z.string().trim().min(1).max(160),
        text: z
          .string()
          .max(4 * 1024 * 1024)
          .optional(),
      })
    )
    .handler(({ context, input }) => context.artifacts.create(input)),
  delete: artifacts
    .input(z.object({ id: z.string().min(1) }))
    .handler(({ context, input }) => context.artifacts.delete(input.id)),
  get: artifacts
    .input(z.object({ id: z.string().min(1) }))
    .handler(async ({ context, input }) => {
      const details = await context.artifacts.get(input.id);
      if (details === null) {
        throw new ORPCError("NOT_FOUND", { message: "Artifact not found" });
      }
      return details;
    }),
  list: artifacts
    .input(
      z
        .object({
          cursor: cursorSchema.optional(),
          includeArchived: z.boolean().optional(),
          limit: z.number().int().positive().max(200).optional(),
          query: z.string().max(200).optional(),
          type: z.string().trim().min(1).max(160).optional(),
        })
        .optional()
    )
    .handler(({ context, input }) => context.artifacts.list(input ?? {})),
  readText: artifacts
    .input(
      z.object({
        id: z.string().min(1),
        path: z.string().min(1).optional(),
      })
    )
    .handler(async ({ context, input }) => {
      const preview = await context.artifacts.readText(input.id, input.path);
      if (preview === null) {
        throw new ORPCError("NOT_FOUND", {
          message: "Artifact file not found",
        });
      }
      return preview;
    }),
  thumbnail: artifacts
    .input(z.object({ id: z.string().min(1) }))
    .handler(({ context, input }) => context.artifacts.thumbnail(input.id)),
  unarchive: artifacts
    .input(z.object({ id: z.string().min(1) }))
    .handler(({ context, input }) => context.artifacts.unarchive(input.id)),
  update: artifacts
    .input(
      z.object({
        description: z.string().max(4000).nullable().optional(),
        id: z.string().min(1),
        name: z.string().trim().min(1).max(160).optional(),
      })
    )
    .handler(({ context, input }) =>
      context.artifacts.update(input.id, {
        ...(input.description === undefined
          ? {}
          : { description: input.description }),
        ...(input.name === undefined ? {} : { name: input.name }),
      })
    ),
  watch: artifacts
    .input(
      z
        .object({
          includeArchived: z.boolean().optional(),
        })
        .optional()
    )
    .handler(({ context, input, signal }) =>
      context.artifacts.watch({
        ...(input?.includeArchived === undefined
          ? {}
          : { includeArchived: input.includeArchived }),
        ...(signal === undefined ? {} : { signal }),
      })
    ),
};
