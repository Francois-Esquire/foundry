import { z } from "zod";
import { APPROVAL_DECISIONS } from "~/shared/approvals";
import { base, refusals, requires } from "../context";

const approvals = base.use(requires(["approvals"])).use(refusals);

export const approvalsRouter = {
  list: approvals.handler(({ context }) => context.approvals.list()),
  resolve: approvals
    .input(
      z.object({
        decision: z.enum(APPROVAL_DECISIONS),
        grantId: z.string().min(1).max(200),
        reason: z.string().trim().min(1).max(500).optional(),
      })
    )
    .handler(({ context, input }) =>
      context.approvals.resolve({
        decision: input.decision,
        grantId: input.grantId,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      })
    ),
  watch: approvals.handler(async function* ({ context, signal }) {
    for await (const snapshot of context.approvals.watch(signal)) {
      yield snapshot;
    }
  }),
};
