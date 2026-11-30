import { z } from "zod";
import { base, refusals, requires } from "../context";

const id = z.object({ id: z.string().min(1) });
const grant = id.extend({ capability: z.string().min(1).max(200) });
const access = base.use(requires(["access"])).use(refusals);

export const accessRouter = {
  approve: access
    .input(grant)
    .handler(({ context, input }) =>
      context.access.approve(input.id, input.capability)
    ),
  get: access
    .input(id)
    .handler(({ context, input }) => context.access.get(input.id)),
  liftRestriction: access
    .input(id.extend({ restrictionId: z.string().min(1).max(200) }))
    .handler(({ context, input }) =>
      context.access.liftRestriction(input.id, input.restrictionId)
    ),
  restrict: access
    .input(
      grant.extend({
        kind: z.enum(["deny", "require-direct-grant"]),
        reason: z.string().trim().min(1).max(500),
        version: z.number().int().positive().optional(),
      })
    )
    .handler(({ context, input }) =>
      context.access.restrict(input.id, {
        capability: input.capability,
        kind: input.kind,
        reason: input.reason,
        ...(input.version === undefined ? {} : { version: input.version }),
      })
    ),
  revoke: access
    .input(grant)
    .handler(({ context, input }) =>
      context.access.revoke(input.id, input.capability)
    ),
};
