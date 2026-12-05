import type {
  CompanionArtifactDraft,
  ProposalBase,
  ProposalBaseSnapshot,
} from "@foundry/agentic-kit/command";
import type { Workbooks } from "../composition";
import {
  answered,
  type Draft,
  dirty,
  edit,
  keepMine,
  opened,
  takeTheirs,
} from "../draft";
import type { WorkbookOperation } from "../workbook/operations";
import type { Workbook } from "../workbook/workbook";
import type {
  OpenWorkbook,
  ReferenceArtifactContent,
  ReferenceArtifactSummary,
  SavedCopyResult,
  WorkbookHost,
} from "./host";
import {
  applyEdit,
  baseSnapshotOf,
  createWorkbookCopy,
  evaluateReload,
  followWorkbookWatch,
  type PreparedSheetProposal,
  ProposalSlot,
  unchanged,
  viewOf,
  type WorkbookEdit,
  type WorkbookView,
} from "./session-edits";

export type {
  PreparedSheetProposal,
  WorkbookEdit,
  WorkbookView,
} from "./session-edits";

export interface EditorSnapshot {
  readonly binding: string | null;
  readonly conflict: boolean;
  readonly contentRevision: number;
  readonly creating: boolean;
  readonly dirty: boolean;
  readonly message: string;
  readonly name: string;
  readonly newer: boolean;
  readonly ready: boolean;
  readonly saving: boolean;
  readonly workbook?: WorkbookView;
  readonly writable: boolean;
}

export interface AcceptProposalOptions {
  readonly hasPendingInput?: boolean;
}

export class EditorSession {
  readonly #host: WorkbookHost;
  readonly #workbooks: Workbooks;
  readonly #listeners = new Set<() => void>();
  readonly #abort = new AbortController();
  readonly #proposals = new ProposalSlot();
  #binding: string | null;
  #draft?: Draft;
  #workbook?: Workbook;
  #view?: WorkbookView;
  #commandGuard = false as boolean;
  #started = false as boolean;
  #opening: Promise<void> | null = null;
  #following = false as boolean;
  #generation = 0;
  #contentRevision = 0;
  #state: EditorSnapshot;

  constructor(
    host: WorkbookHost,
    workbooks: Workbooks,
    binding: string | null
  ) {
    this.#host = host;
    this.#workbooks = workbooks;
    this.#binding = binding;
    this.#state = {
      binding,
      conflict: false,
      contentRevision: 0,
      creating: false,
      dirty: false,
      message: "",
      name: "Sheets",
      newer: false,
      ready: false,
      saving: false,
      writable: false,
    };
  }

  readonly getSnapshot = (): EditorSnapshot => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  setWatchGuard(active: boolean): void {
    this.#commandGuard = active;
  }

  currentBaseSnapshot(): ProposalBaseSnapshot | null {
    return baseSnapshotOf(this.#binding, this.#draft, this.#contentRevision);
  }

  proposalBase(scopeLabel: string): ProposalBase | null {
    const snap = this.currentBaseSnapshot();
    return snap ? { ...snap, scopeLabel, token: crypto.randomUUID() } : null;
  }

  validateWorkbookText(text: string): void {
    const openedBook = this.#workbooks.open(text);
    openedBook.close();
  }

  async start(): Promise<void> {
    if (this.#started) {
      return;
    }
    this.#started = true;
    if (!this.#binding) {
      this.#publish({ message: "No workbook open", ready: true });
      return;
    }
    await this.#serialized(this.#open(this.#binding));
  }

  apply(change: WorkbookEdit): boolean {
    const workbook = this.#workbook;
    const draft = this.#draft;
    if (!(workbook && draft && this.#state.writable)) {
      return false;
    }
    try {
      if (unchanged(workbook, change)) {
        return false;
      }
      applyEdit(workbook, change);
    } catch (error) {
      this.#failure(error);
      return false;
    }
    this.#generation += 1;
    this.#contentRevision += 1;
    this.#draft = edit(draft, workbook.toFile());
    this.#view = viewOf(workbook);
    this.#publish({ message: "Unsaved edits" });
    return true;
  }

  prepareProposal(
    base: ProposalBase,
    operations: readonly WorkbookOperation[],
    companions: readonly CompanionArtifactDraft[] = []
  ): PreparedSheetProposal {
    return this.#proposals.prepare(
      this.#proposalContext(),
      base,
      operations,
      companions
    );
  }

  acceptProposal(
    proposalId: string,
    options: AcceptProposalOptions = {}
  ): boolean {
    const result = this.#proposals.takeForAccept(
      proposalId,
      this.#proposalContext(),
      options.hasPendingInput === true
    );
    if (!result.ok) {
      if (result.message) {
        this.#publish({ message: result.message });
      }
      return false;
    }
    const previous = this.#workbook;
    const draft = this.#draft;
    if (!(previous && draft)) {
      result.candidate.close();
      return false;
    }
    this.#workbook = result.candidate;
    this.#view = viewOf(result.candidate);
    this.#draft = edit(draft, result.candidate.toFile());
    this.#generation += 1;
    this.#contentRevision += 1;
    previous.close();
    this.#publish({ message: "Unsaved edits" });
    return true;
  }

  discardProposal(proposalId?: string): void {
    this.#proposals.discard(proposalId);
  }

  async save(): Promise<void> {
    const binding = this.#binding;
    const draft = this.#draft;
    if (
      !(binding && draft && dirty(draft)) ||
      this.#state.saving ||
      !this.#state.writable
    ) {
      return;
    }
    const { text: sent, base } = draft;
    this.#generation += 1;
    this.#publish({ message: "Saving…", saving: true });
    try {
      const answer = await this.#host.save(
        binding,
        base.digest,
        sent,
        this.#abort.signal,
        base.contentId
      );
      if (this.#abort.signal.aborted || !this.#draft) {
        return;
      }
      this.#draft = answered(this.#draft, sent, answer);
      this.#generation += 1;
      this.#publish({
        message:
          answer.kind === "saved" ? "Saved" : `Not saved: ${answer.kind}`,
        saving: false,
      });
    } catch (error) {
      this.#publish({ saving: false });
      this.#failure(error);
      return;
    }
    await this.#reloadIfClean();
  }

  async saveAsCopy(name: string): Promise<SavedCopyResult> {
    const saved = await createWorkbookCopy(
      this.#host,
      this.#workbooks,
      this.#workbook,
      name,
      this.#abort.signal
    );
    this.#publish({ message: `Saved copy: ${saved.name}` });
    return saved;
  }

  async listReferences(): Promise<readonly ReferenceArtifactSummary[]> {
    return this.#host.listReferences
      ? await this.#host.listReferences(this.#abort.signal)
      : [];
  }

  async readReference(artifactId: string): Promise<ReferenceArtifactContent> {
    if (!this.#host.readReference) {
      throw new Error("Reading references is unavailable in this host");
    }
    return await this.#host.readReference(artifactId, this.#abort.signal);
  }

  create(): Promise<void> {
    if (this.#opening) {
      return this.#opening;
    }
    if (this.#binding) {
      return Promise.resolve();
    }
    this.#started = true;
    return this.#serialized(this.#createAndOpen());
  }

  async loadNewer(): Promise<void> {
    await this.#reload(true);
  }

  keepLocal(): void {
    if (!this.#draft?.conflict || this.#state.saving) {
      return;
    }
    this.#draft = keepMine(this.#draft);
    this.#generation += 1;
    this.#publish({
      message: "Keeping your version: save to replace the other one",
    });
  }

  takeSaved(): void {
    if (!this.#draft?.conflict || this.#state.saving) {
      return;
    }
    const next = takeTheirs(this.#draft);
    try {
      this.#install(next.text);
    } catch (error) {
      this.#failure(error);
      return;
    }
    const text = this.#workbook?.toFile() ?? next.text;
    this.#draft = { ...next, saved: text, text };
    this.#publish({ message: "Showing the saved version" });
    this.#reloadIfClean().catch((error: unknown) => this.#failure(error));
  }

  dispose(): void {
    this.close();
  }

  close(): void {
    this.#abort.abort();
    this.#proposals.clear();
    this.#workbook?.close();
    this.#listeners.clear();
  }

  #proposalContext() {
    return {
      current: this.currentBaseSnapshot(),
      draft: this.#draft,
      saving: this.#state.saving,
      workbook: this.#workbook,
      writable: this.#state.writable,
    };
  }

  #isWatchGuarded(): boolean {
    return this.#commandGuard || this.#proposals.hasActive;
  }

  #serialized(opening: Promise<void>): Promise<void> {
    const current = opening.finally(() => {
      if (this.#opening === current) {
        this.#opening = null;
      }
    });
    this.#opening = current;
    return current;
  }

  async #createAndOpen(): Promise<void> {
    const blank = this.#workbooks.create();
    const text = blank.toFile();
    blank.close();
    this.#publish({ creating: true, message: "Creating a workbook…" });
    try {
      const binding = await this.#host.create(text, this.#abort.signal);
      if (this.#abort.signal.aborted) {
        return;
      }
      this.#binding = binding;
      this.#publish({ creating: false });
      await this.#open(binding);
    } catch (error) {
      this.#publish({ creating: false });
      this.#failure(error);
    }
  }

  async #open(binding: string): Promise<void> {
    let document: OpenWorkbook;
    try {
      document = await this.#host.read(binding, this.#abort.signal);
      if (this.#abort.signal.aborted || binding !== this.#binding) {
        return;
      }
      this.#install(document.text);
    } catch (error) {
      this.#failure(error);
      return;
    }
    this.#loaded(document, document.writable ? "Saved" : "Read only");
    const after = this.#draft?.base;
    if (!this.#following && after) {
      this.#following = true;
      followWorkbookWatch({
        after,
        binding,
        getDraft: () => this.#draft,
        host: this.#host,
        isGuarded: () => this.#isWatchGuarded(),
        onMessage: (message) => this.#publish({ message }),
        onRemoved: () => {
          this.#proposals.clear();
          this.#publish({
            message: "This workbook was removed. Your edits are still here.",
            writable: false,
          });
        },
        onUpdate: (draft) => {
          this.#draft = draft;
          this.#publish({});
        },
        reload: () => this.#reload(false),
        signal: this.#abort.signal,
      }).catch((error: unknown) => this.#failure(error));
    }
  }

  async #reloadIfClean(): Promise<void> {
    const draft = this.#draft;
    if (draft?.newer && !dirty(draft) && !this.#isWatchGuarded()) {
      await this.#reload(false);
    }
  }

  async #reload(discard: boolean): Promise<void> {
    const binding = this.#binding;
    if (!(binding && this.#draft) || this.#state.saving) {
      return;
    }
    const started = this.#generation;
    const reported = this.#draft.newer;
    let document: OpenWorkbook;
    try {
      document = await this.#host.read(binding, this.#abort.signal, {
        refresh: true,
      });
    } catch (error) {
      this.#failure(error);
      return;
    }
    const draft = this.#draft;
    if (this.#abort.signal.aborted || !draft) {
      return;
    }
    const outcome = evaluateReload({
      discard,
      document,
      draft,
      guarded: this.#isWatchGuarded(),
      raced: started !== this.#generation || this.#state.saving,
      reported,
    });
    if (outcome.kind !== "apply") {
      this.#draft = outcome.draft;
      this.#publish(
        outcome.kind === "keep-local" ? { message: outcome.message } : {}
      );
      return;
    }
    try {
      this.#install(outcome.document.text);
    } catch (error) {
      this.#failure(error);
      return;
    }
    this.#loaded(outcome.document, "Updated from a newer save");
  }

  #install(text: string): void {
    const next = this.#workbooks.open(text);
    this.#proposals.clear();
    this.#workbook?.close();
    this.#workbook = next;
    this.#view = viewOf(next);
    this.#generation += 1;
    this.#contentRevision += 1;
  }

  #loaded(document: OpenWorkbook, message: string): void {
    this.#draft = opened(
      document.base,
      this.#workbook?.toFile() ?? document.text
    );
    this.#publish({
      message,
      name: document.name,
      ready: true,
      writable: document.writable,
    });
  }

  #publish(change: Partial<EditorSnapshot>): void {
    if (this.#abort.signal.aborted) {
      return;
    }
    const draft = this.#draft;
    this.#state = {
      ...this.#state,
      ...change,
      binding: this.#binding,
      conflict: Boolean(draft?.conflict),
      contentRevision: this.#contentRevision,
      dirty: draft ? dirty(draft) : false,
      newer: Boolean(draft?.newer),
      workbook: this.#view,
    };
    for (const listener of this.#listeners) {
      listener();
    }
  }

  #failure(error: unknown): void {
    this.#publish({
      message: error instanceof Error ? error.message : "The operation failed",
      ready: true,
    });
  }
}
