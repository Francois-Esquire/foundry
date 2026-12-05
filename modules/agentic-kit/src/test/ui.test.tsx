// @vitest-environment happy-dom

import {
  createCommandStore,
  type ProposalBase,
  useCommandStore,
} from "@foundry/agentic-kit/command";
import { createArtifactEntryClient } from "@foundry/agentic-kit/draft";
import {
  AgenticPlane,
  CommandBar,
  commandActions,
  RunToast,
  useTheme,
} from "@foundry/agentic-kit/ui";
import { useEditorState } from "@foundry/agentic-kit/view";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useCallback } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeGateway } from "./helpers/gateway";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
});

const base: ProposalBase = {
  binding: "bind-ui-1",
  contentId: "cnt-1",
  draftRevision: 1,
  savedDigest: "sha256:v1",
  scopeLabel: "Range B2:D12",
  token: "tok-ui-1",
};

const REFERENCE_CHIPS = [{ id: "ref-1", name: "Q3 Budget.md" }] as const;

describe("Agentic UI surfaces, useEditorState waiting notice, and useTheme", () => {
  it("sweeps CommandBar, RunToast -> AgenticPlane transition, waiting banner, accept/discard, and companion create", async () => {
    const fake = createFakeGateway();
    const artifacts = createArtifactEntryClient(fake.client);
    const store = createCommandStore<{ readonly summary: string }>({
      artifacts,
      gateway: fake.client,
    });
    const themeStream = fake.queueThemeStream();
    const accepted: string[] = [];

    function Harness() {
      const state = useCommandStore(store);
      const theme = useTheme(fake.client);
      const { waitingCapabilities } = useEditorState(
        store.isBusyOrUndecided(),
        { binding: "bind-ui-1" }
      );

      const handleAccept = useCallback(() => {
        store.accept();
      }, []);
      const handleCancel = useCallback(() => {
        store.cancel();
      }, []);
      const handleDiscard = useCallback(() => {
        store.discard();
      }, []);
      const handleOpenPlane = useCallback(() => {
        store.setPlaneOpen(true);
      }, []);
      const handleClosePlane = useCallback(() => {
        store.setPlaneOpen(false);
      }, []);
      const handleRetry = useCallback(() => {
        store.retry();
      }, []);
      const handleCreateCompanion = useCallback((index: number) => {
        store.createCompanion(index);
      }, []);
      const handleUpdateCompanionName = useCallback(
        (index: number, name: string) => {
          store.updateCompanion(index, { name });
        },
        []
      );
      const handleSubmit = useCallback((prompt: string) => {
        store.submit({
          base,
          buildProposal: (text) => ({
            companions: [
              {
                content: "# Forecast Notes",
                mime: "text/markdown",
                name: "Forecast Notes",
              },
            ],
            kind: "proposal",
            narration: ["Calculated totals"],
            proposal: { summary: text },
          }),
          onAccept: (proposal) => {
            accepted.push(proposal.summary);
          },
          prompt,
          transport: { input: { prompt }, kind: "inline" },
        });
      }, []);

      return (
        <div className="ak-workspace-shell" data-resolved-theme={theme}>
          <div className="ak-editor-stage">
            <div className="ak-floating-dock">
              <RunToast
                changeCount={state.proposal ? 2 : undefined}
                onDismiss={handleDiscard}
                onOpenPlane={handleOpenPlane}
                state={state}
              />
              <CommandBar
                onAccept={handleAccept}
                onCancel={handleCancel}
                onDiscard={handleDiscard}
                onInspect={handleOpenPlane}
                onRetry={handleRetry}
                onSubmit={handleSubmit}
                references={REFERENCE_CHIPS}
                scopeLabel={base.scopeLabel}
                state={state}
                waitingCapabilities={waitingCapabilities}
              />
            </div>
          </div>
          <AgenticPlane
            onAccept={handleAccept}
            onClose={handleClosePlane}
            onCreateCompanion={handleCreateCompanion}
            onDiscard={handleDiscard}
            onRerun={handleRetry}
            onUpdateCompanionName={handleUpdateCompanionName}
            state={state}
          >
            {state.proposal ? (
              <div data-testid="module-preview">{state.proposal.summary}</div>
            ) : null}
          </AgenticPlane>
        </div>
      );
    }

    render(<Harness />);

    themeStream.push({ effective: "dark", mode: "dark", revision: 1 });
    await waitFor(() => {
      expect(document.documentElement.dataset.theme, "dark theme applied").toBe(
        "dark"
      );
    });

    const channel = new MessageChannel();
    const hostReports: unknown[] = [];
    channel.port1.addEventListener(
      "message",
      (event: MessageEvent<unknown>) => {
        hostReports.push(event.data);
      }
    );
    channel.port1.start();

    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          binding: "bind-ui-1",
          nonce: "nonce-123",
          type: "foundry.editor-state/connect",
          version: 1,
          view: "editor",
        },
        ports: [channel.port2],
        source: window.parent,
      })
    );

    channel.port1.postMessage({
      capabilities: ["works.ai.stream"],
      type: "foundry.approvals/waiting",
      version: 1,
    });

    await waitFor(() => {
      expect(
        screen.getByText("Waiting for your approval in Works…"),
        "waiting banner rendered"
      ).toBeTruthy();
    });

    expect(
      hostReports.every(
        (msg) =>
          typeof msg === "object" &&
          msg !== null &&
          (msg as { type?: string }).type === "foundry.editor-state/report"
      ),
      "module never posts approval decisions"
    ).toBe(true);

    channel.port1.postMessage({
      capabilities: [],
      type: "foundry.approvals/waiting",
      version: 1,
    });
    await waitFor(() => {
      expect(
        screen.queryByText("Waiting for your approval in Works…")
      ).toBeNull();
    });

    const aiStream = fake.queueAiStream();
    const textarea = screen.getByLabelText("Agentic command");
    fireEvent.change(textarea, { target: { value: "Update Q4 projections" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    await waitFor(() => {
      expect(
        screen.getByText("Stop"),
        "Stop button visible while running"
      ).toBeTruthy();
      expect(
        screen.getByText("Open Agentic Plane"),
        "RunToast visible"
      ).toBeTruthy();
    });

    aiStream.push({
      model: "claude-sonnet",
      provider: "anthropic",
      text: "Updated 2 cells",
      type: "finish",
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    });
    aiStream.complete();

    await waitFor(() => {
      expect(
        screen.getByText("Ready to review"),
        "RunToast ready badge"
      ).toBeTruthy();
      expect(screen.getByText("2 edits"), "RunToast edit count").toBeTruthy();
      expect(
        screen.getByText("1 companion artifact"),
        "RunToast companion count"
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Open Agentic Plane"));
    await waitFor(() => {
      expect(
        screen.getByLabelText("Agentic Plane"),
        "Agentic Plane open"
      ).toBeTruthy();
      expect(
        screen.queryByText("Open Agentic Plane"),
        "RunToast hidden while plane is open"
      ).toBeNull();
      expect(screen.getByTestId("module-preview").textContent).toBe(
        "Updated 2 cells"
      );
    });

    const nameInput = screen.getByLabelText("Companion artifact name 1");
    fireEvent.change(nameInput, { target: { value: "Board Summary" } });
    expect(
      screen.getByText("board-summary.md"),
      "safe path updated"
    ).toBeTruthy();

    fireEvent.click(screen.getByText("Create artifact"));
    await waitFor(() => {
      expect(
        screen.getByText("Created"),
        "companion created badge"
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Accept selected"));
    await waitFor(() => {
      expect(accepted, "proposal accepted").toEqual(["Updated 2 cells"]);
      expect(screen.queryByLabelText("Agentic Plane")).toBeNull();
    });

    channel.port1.close();
  });

  it("ignores Enter during IME composition, renders valid button HTML in RunToast, and keeps action labels consistent", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<{ readonly summary: string }>({
      gateway: fake.client,
    });
    const submitted: string[] = [];

    function Harness() {
      const state = useCommandStore(store);
      const handleCancel = useCallback(() => {
        store.cancel();
      }, []);
      const handleDiscard = useCallback(() => {
        store.discard();
      }, []);
      const handleOpenPlane = useCallback(() => {
        store.setPlaneOpen(true);
      }, []);
      const handleClosePlane = useCallback(() => {
        store.setPlaneOpen(false);
      }, []);
      const handleRetry = useCallback(() => {
        store.retry();
      }, []);
      const handleSubmit = useCallback((prompt: string) => {
        submitted.push(prompt);
        store.submit({
          base,
          buildProposal: (text) => ({
            kind: "proposal",
            proposal: { summary: text },
          }),
          prompt,
          transport: { input: { prompt }, kind: "inline" },
        });
      }, []);

      return (
        <div>
          <RunToast
            changeCount={state.proposal ? 1 : undefined}
            onDismiss={handleDiscard}
            onOpenPlane={handleOpenPlane}
            state={state}
          />
          <CommandBar
            onCancel={handleCancel}
            onDiscard={handleDiscard}
            onRerun={handleRetry}
            onRetry={handleRetry}
            onSubmit={handleSubmit}
            scopeLabel={base.scopeLabel}
            state={state}
          />
          <AgenticPlane
            onClose={handleClosePlane}
            onDiscard={handleDiscard}
            onRerun={handleRetry}
            onRetry={handleRetry}
            state={state}
          />
        </div>
      );
    }

    const { container } = render(<Harness />);

    const textarea = screen.getByLabelText("Agentic command");
    fireEvent.change(textarea, { target: { value: "日本語入力" } });
    fireEvent.keyDown(textarea, {
      isComposing: true,
      key: "Enter",
      shiftKey: false,
    });
    expect(submitted, "Enter while IME composing does not submit").toEqual([]);

    const aiStream = fake.queueAiStream();
    fireEvent.keyDown(textarea, {
      isComposing: false,
      key: "Enter",
      shiftKey: false,
    });
    expect(submitted, "Enter outside IME submits").toEqual(["日本語入力"]);

    await waitFor(() => {
      expect(container.querySelector(".ak-run-toast-trigger")).toBeTruthy();
    });
    const trigger = container.querySelector(".ak-run-toast-trigger");
    expect(
      trigger?.querySelector("div, p"),
      "RunToast button contains zero block elements"
    ).toBeNull();

    aiStream.error("transport-closed", "Disconnected");
    await waitFor(() => {
      expect(
        screen.getByText("Retry"),
        "CommandBar failed shows Retry"
      ).toBeTruthy();
      expect(
        screen.getByText("Dismiss"),
        "CommandBar failed shows Dismiss"
      ).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Open Agentic Plane"));
    await waitFor(() => {
      const retryButtons = screen.getAllByText("Retry");
      const dismissButtons = screen.getAllByText("Dismiss");
      expect(
        retryButtons.length,
        "AgenticPlane and CommandBar both show Retry on failed run"
      ).toBe(2);
      expect(
        dismissButtons.length,
        "AgenticPlane and CommandBar both show Dismiss on failed run"
      ).toBe(2);
    });

    store.fail("too-large", "Workbook too large");
    await waitFor(() => {
      expect(
        screen.queryByText("Retry"),
        "pre-run fail hides Retry button"
      ).toBeNull();
      expect(
        screen.getAllByText("Dismiss").length,
        "pre-run fail still offers Dismiss"
      ).toBe(2);
    });
  });

  it("dispatches onRerun and onRetry strictly without silent fallback", async () => {
    const fake = createFakeGateway();
    const store = createCommandStore<string>({ gateway: fake.client });
    const calls: string[] = [];

    const stream = fake.queueAiStream();
    const done = store.submit({
      base,
      buildProposal: (text) => ({ kind: "proposal", proposal: text }),
      prompt: "Check strict retry handlers",
      transport: { input: { prompt: "Check" }, kind: "inline" },
    });
    stream.push({ text: "ok", type: "finish" });
    stream.complete();
    await done;

    store.markStale("Edited locally");
    store.setPlaneOpen(true);

    const staleState = store.getSnapshot();
    expect(commandActions(staleState).retry).toEqual({
      action: "rerun",
      label: "Re-run",
    });

    const noop = () => undefined;
    const handleRetry = () => {
      calls.push("retry");
    };
    const handleRerun = () => {
      calls.push("rerun");
    };

    const { rerender } = render(
      <div>
        <CommandBar
          onCancel={noop}
          onRetry={handleRetry}
          onSubmit={noop}
          scopeLabel={base.scopeLabel}
          state={staleState}
        />
        <AgenticPlane onClose={noop} onRetry={handleRetry} state={staleState} />
      </div>
    );
    expect(
      screen.queryByText("Re-run"),
      "stale state never falls back to onRetry when onRerun is missing"
    ).toBeNull();

    rerender(
      <div>
        <CommandBar
          onCancel={noop}
          onRerun={handleRerun}
          onRetry={handleRetry}
          onSubmit={noop}
          scopeLabel={base.scopeLabel}
          state={staleState}
        />
        <AgenticPlane
          onClose={noop}
          onRerun={handleRerun}
          onRetry={handleRetry}
          state={staleState}
        />
      </div>
    );
    const rerunButtons = screen.getAllByText("Re-run");
    expect(rerunButtons.length).toBe(2);
    const [firstRerunButton] = rerunButtons;
    if (firstRerunButton) {
      fireEvent.click(firstRerunButton);
    }
    expect(calls).toEqual(["rerun"]);

    const failStream = fake.queueAiStream();
    const failRun = store.submit({
      base,
      buildProposal: (text) => ({ kind: "proposal", proposal: text }),
      prompt: "Will fail",
      transport: { input: { prompt: "Will fail" }, kind: "inline" },
    });
    failStream.error("transport-closed", "Offline");
    await failRun;
    const failedState = store.getSnapshot();
    expect(commandActions(failedState).retry).toEqual({
      action: "retry",
      label: "Retry",
    });

    rerender(
      <div>
        <CommandBar
          onCancel={noop}
          onRerun={handleRerun}
          onSubmit={noop}
          scopeLabel={base.scopeLabel}
          state={failedState}
        />
        <AgenticPlane
          onClose={noop}
          onRerun={handleRerun}
          state={failedState}
        />
      </div>
    );
    expect(
      screen.queryByText("Retry"),
      "failed state never falls back to onRerun when onRetry is missing"
    ).toBeNull();
  });
});
