import { ARTIFACT_STATUSES } from "@foundry/artifacts";
import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { base, refusals, requires } from "../context";

const artifacts = base.use(requires(["artifacts"])).use(refusals);
const editors = base.use(requires(["editors"])).use(refusals);

const cursorSchema = z.object({
  createdAt: z.number().int(),
  id: z.string().min(1),
});

export const artifactsRouter = {
  archive: artifacts
    .input(z.object({ id: z.string().min(1) }))
    .handler(({ context, input }) => context.artifacts.archive(input.id)),
  clearDefaultEditor: editors
    .input(z.object({ mime: z.string().trim().min(1).max(160) }))
    .handler(({ context, input }) =>
      context.editors.clearDefaultEditor(input.mime)
    ),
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
  editors: editors
    .input(
      z
        .object({
          entry: z.string().min(1).max(512).optional(),
          id: z.string().min(1).optional(),
          mime: z.string().trim().min(1).max(160).optional(),
        })
        .refine(
          (value) => (value.id === undefined) !== (value.mime === undefined),
          "Provide either an artifact id or a MIME type"
        )
    )
    .handler(({ context, input }) => context.editors.editors(input)),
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
          status: z.enum(ARTIFACT_STATUSES).optional(),
          type: z.string().trim().min(1).max(160).optional(),
        })
        .optional()
    )
    .handler(({ context, input }) => context.artifacts.list(input ?? {})),
  open: editors
    .input(
      z
        .object({
          choose: z.boolean().optional(),
          entry: z.string().min(1).max(512).optional(),
          id: z.string().min(1),
          moduleId: z.string().min(1).optional(),
          rememberDefault: z.boolean().optional(),
          view: z.string().min(1).optional(),
        })
        .refine(
          (value) =>
            (value.moduleId === undefined) === (value.view === undefined),
          "Provide both moduleId and view when choosing a specific editor"
        )
    )
    .handler(({ context, input }) => context.editors.open(input)),
  readText: artifacts
    .input(
      z.object({
        digest: z.string().min(1).optional(),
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
  setDefaultEditor: editors
    .input(
      z.object({
        mime: z.string().trim().min(1).max(160),
        moduleId: z.string().min(1),
        view: z.string().min(1),
      })
    )
    .handler(({ context, input }) => context.editors.setDefaultEditor(input)),
  thumbnail: artifacts
    .input(
      z.object({
        contentId: z.string().min(1).optional(),
        id: z.string().min(1),
      })
    )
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
  watch: artifacts.handler(({ context, signal }) =>
    context.artifacts.watch(signal)
  ),
};
