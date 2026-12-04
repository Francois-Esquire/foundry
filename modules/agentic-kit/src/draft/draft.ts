export interface SavedBase {
  readonly contentId: string;
  readonly digest: string;
}

export interface DraftConflict {
  readonly contentId: string;
  readonly digest: string;
  readonly text: string;
}

export interface Draft {
  readonly base: SavedBase;
  readonly conflict: DraftConflict | null;
  readonly newer: SavedBase | null;
  readonly saved: string;
  readonly text: string;
}

export interface WatchEvent {
  readonly artifactId?: string;
  readonly contentId: string | null;
  readonly entry: {
    readonly bytes?: number;
    readonly digest: string;
    readonly mime?: string | null;
    readonly path?: string;
  } | null;
  readonly gap?: boolean;
  readonly kind: "change" | "removed" | "snapshot";
  readonly updatedAt?: string | null;
}

export type SaveAnswer =
  | {
      readonly bytes?: number;
      readonly contentId?: string;
      readonly digest: string;
      readonly evidence?: "recorded" | "recovery-required";
      readonly kind: "saved";
      readonly retried?: boolean;
      readonly updatedAt?: string;
    }
  | {
      readonly current: {
        readonly bytes?: number;
        readonly contentId?: string;
        readonly digest: string;
        readonly text: string;
      };
      readonly kind: "conflict";
    }
  | {
      readonly kind:
        | "denied"
        | "failed"
        | "refused"
        | "stale"
        | "uncertain"
        | (string & {});
      readonly reason?: string;
    };

export function sameBase(left: SavedBase, right: SavedBase): boolean {
  return left.contentId === right.contentId && left.digest === right.digest;
}

export function newerThan(
  newer: SavedBase | null,
  base: SavedBase
): SavedBase | null {
  return newer && !sameBase(newer, base) ? newer : null;
}

export function opened(base: SavedBase, text: string): Draft {
  return { base, conflict: null, newer: null, saved: text, text };
}

export function edit(draft: Draft, text: string): Draft {
  return { ...draft, text };
}

export function dirty(draft: Draft): boolean {
  return draft.text !== draft.saved || draft.conflict !== null;
}

export function reloaded(
  draft: Draft,
  base: SavedBase,
  text: string,
  started: Draft = draft
): Draft {
  if (draft !== started) {
    return { ...draft, newer: newerThan(base, draft.base) };
  }
  return opened(base, text);
}

export function observed(
  draft: Draft,
  event: WatchEvent
): {
  readonly draft: Draft;
  readonly reload: SavedBase | null;
  readonly removed: boolean;
} {
  if (event.kind === "removed" || !(event.entry && event.contentId)) {
    return { draft, reload: null, removed: true };
  }
  const seen: SavedBase = {
    contentId: event.contentId,
    digest: event.entry.digest,
  };
  if (sameBase(seen, draft.base)) {
    return { draft: { ...draft, newer: null }, reload: null, removed: false };
  }
  if (dirty(draft)) {
    return { draft: { ...draft, newer: seen }, reload: null, removed: false };
  }
  return { draft: { ...draft, newer: seen }, reload: seen, removed: false };
}

export function answered(
  draft: Draft,
  sent: string,
  answer: SaveAnswer
): Draft {
  if (answer.kind === "saved" && "digest" in answer) {
    const base: SavedBase = {
      contentId: answer.contentId ?? draft.base.contentId,
      digest: answer.digest,
    };
    return {
      ...draft,
      base,
      conflict: null,
      newer: newerThan(draft.newer, base),
      saved: sent,
    };
  }
  if (answer.kind === "conflict" && "current" in answer) {
    return {
      ...draft,
      conflict: {
        contentId: answer.current.contentId ?? draft.base.contentId,
        digest: answer.current.digest,
        text: answer.current.text,
      },
    };
  }
  return draft;
}

export function keepMine(draft: Draft): Draft {
  if (!draft.conflict) {
    return draft;
  }
  const base: SavedBase = {
    contentId: draft.conflict.contentId,
    digest: draft.conflict.digest,
  };
  return {
    ...draft,
    base,
    conflict: null,
    newer: newerThan(draft.newer, base),
    saved: draft.conflict.text,
  };
}

export function takeTheirs(draft: Draft): Draft {
  if (!draft.conflict) {
    return draft;
  }
  const base: SavedBase = {
    contentId: draft.conflict.contentId,
    digest: draft.conflict.digest,
  };
  return {
    ...opened(base, draft.conflict.text),
    newer: newerThan(draft.newer, base),
  };
}
