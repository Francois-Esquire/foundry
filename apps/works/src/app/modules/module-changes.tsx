import { useCallback } from "react";
import { Button } from "~/app/components/button";
import type { AuthoringProposalFiles } from "~/shared/authoring";
import { ModuleFileDiff } from "./module-code";
import type { ProposalConflict } from "./proposal";

function ConflictFile({
  conflict,
  resolve,
}: {
  conflict: ProposalConflict;
  resolve: (conflict: ProposalConflict, choice: "draft" | "proposal") => void;
}) {
  const keep = useCallback(
    () => resolve(conflict, "draft"),
    [conflict, resolve]
  );
  const take = useCallback(
    () => resolve(conflict, "proposal"),
    [conflict, resolve]
  );
  return (
    <div className="mb-3 overflow-hidden rounded-xl border border-border/40">
      <div className="flex items-center gap-2 px-4 py-2">
        <span className="mr-auto truncate font-mono text-xs">
          {conflict.path}
        </span>
        <Button
          aria-label={`Keep my draft of ${conflict.path}`}
          onClick={keep}
          size="xs"
          variant="outline"
        >
          Keep my draft
        </Button>
        <Button
          aria-label={`Use the proposal for ${conflict.path}`}
          onClick={take}
          size="xs"
        >
          Use proposal
        </Button>
      </div>
      <ModuleFileDiff
        after={conflict.proposal ?? undefined}
        before={conflict.draft ?? undefined}
        path={conflict.path}
      />
    </div>
  );
}

export function ModuleChangesPanel({
  baseline,
  changed,
  closeReview,
  conflicts,
  resolveConflict,
  review,
  reviewError,
  source,
}: {
  baseline: Readonly<Record<string, string>>;
  changed: readonly string[];
  closeReview: () => void;
  conflicts: readonly ProposalConflict[];
  resolveConflict: (
    conflict: ProposalConflict,
    choice: "draft" | "proposal"
  ) => void;
  review: ({ turnId: string } & AuthoringProposalFiles) | null;
  reviewError: string;
  source: Readonly<Record<string, string>>;
}) {
  return (
    <>
      {conflicts.length > 0 && (
        <section aria-label="Conflicts" className="mb-6">
          <h2 className="px-4 pt-2 pb-3 font-medium text-xs">
            Conflicts with chat proposals
          </h2>
          <p className="px-4 pb-3 text-muted-foreground text-xs">
            You and the agent changed these files differently. Each shows your
            draft as the old side and the proposal as the new side; choose one
            whole version.
          </p>
          {conflicts.map((conflict) => (
            <ConflictFile
              conflict={conflict}
              key={`${conflict.turnId}:${conflict.path}`}
              resolve={resolveConflict}
            />
          ))}
        </section>
      )}
      {reviewError && (
        <p className="px-4 pb-3 text-destructive text-xs" role="alert">
          {reviewError}
        </p>
      )}
      {review && (
        <section aria-label="Proposal review" className="mb-6">
          <div className="flex items-center gap-2 px-4 pt-2 pb-3">
            <h2 className="mr-auto font-medium text-xs">
              Proposed changes, against the draft the request started from
            </h2>
            <Button onClick={closeReview} size="xs" variant="ghost">
              Close review
            </Button>
          </div>
          {Object.keys(review.proposal)
            .sort()
            .map((path) => (
              <div
                className="mb-3 overflow-hidden rounded-xl border border-border/40"
                key={path}
              >
                <ModuleFileDiff
                  after={review.proposal[path] ?? undefined}
                  before={review.base[path] ?? undefined}
                  path={path}
                />
              </div>
            ))}
        </section>
      )}
      {changed.length === 0 ? (
        <p className="p-6 text-muted-foreground text-sm">No unsaved changes.</p>
      ) : (
        changed.map((path) => (
          <div
            className="mb-3 overflow-hidden rounded-xl border border-border/40"
            key={path}
          >
            <ModuleFileDiff
              after={source[path]}
              before={baseline[path]}
              path={path}
            />
          </div>
        ))
      )}
    </>
  );
}
