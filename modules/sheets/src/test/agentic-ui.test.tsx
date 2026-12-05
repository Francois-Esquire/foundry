// @vitest-environment happy-dom
import {
  createDeferred,
  createFakeGateway,
} from "@foundry/agentic-kit/testing";
import type { AgentRunResult } from "@foundry/agentic-kit/view";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it } from "vitest";
import { SheetsApp } from "../editor/app";
import { EditorSession } from "../editor/session";
import { FakeHost, workbookFile } from "./helpers/host";
import { workbooks } from "./helpers/workbooks";

const sessions: EditorSession[] = [];
const ports: MessagePort[] = [];
const OPEN_AGENTIC_PLANE = /Open Agentic Plane/;

afterEach(() => {
  cleanup();
  for (const port of ports.splice(0)) {
    port.close();
  }
  for (const session of sessions.splice(0)) {
    session.close();
  }
  delete document.documentElement.dataset.theme;
});

function connectHostPort(binding = "binding") {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  window.dispatchEvent(
    new MessageEvent("message", {
      data: {
        binding,
        nonce: crypto.randomUUID(),
        type: "foundry.editor-state/connect",
        version: 1,
        view: "editor",
      },
      origin: "null",
      ports: [port1],
      source: window.parent,
    })
  );
  return { hostPort: port2 };
}

it("selects a range, streams toast to Agentic Plane, displays waiting approval & HyperFormula preview, accepts, and saves", async () => {
  history.replaceState(null, "", "/?binding=binding");
  const host = new FakeHost(
    workbookFile({ A1: "10", A2: "20", B1: "5", B2: "15" })
  );
  const gateway = createFakeGateway();
  const themeStream = gateway.queueThemeStream();

  const session = new EditorSession(host, workbooks, "binding");
  sessions.push(session);

  render(<SheetsApp gateway={gateway.client} session={session} />);
  await act(() => session.start());

  await act(async () => {
    themeStream.push({ effective: "dark", mode: "dark", revision: 1 });
  });
  await waitFor(() =>
    expect(document.documentElement.dataset.theme).toBe("dark")
  );

  const { hostPort } = connectHostPort("binding");
  await act(async () => {
    hostPort.postMessage({
      capabilities: ["works.ai.stream"],
      type: "foundry.approvals/waiting",
      version: 1,
    });
  });
  await screen.findByText("Waiting for your approval in Works…");

  await act(async () => {
    hostPort.postMessage({
      capabilities: [],
      type: "foundry.approvals/waiting",
      version: 1,
    });
  });
  await waitFor(() =>
    expect(screen.queryByText("Waiting for your approval in Works…")).toBeNull()
  );

  const cellA1 = screen.getByRole("button", { name: "A1: 10" });
  const cellC2 = screen.getByRole("button", { name: "C2, empty" });
  fireEvent.click(cellA1);
  fireEvent.click(cellC2, { shiftKey: true });
  expect(screen.getByText("Sheet1!A1:C2")).toBeTruthy();
  expect(cellC2.closest("td")?.dataset.inRange).toBe("true");

  const aiStream = gateway.queueAiStream();
  const promptInput = screen.getByLabelText("Agentic command");
  fireEvent.change(promptInput, {
    target: { value: "Sum the selected range into C1" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Run" }));

  await act(async () => {
    aiStream.push({ text: "Calculating total for A1:B2\n", type: "delta" });
  });

  const openToastButton = await screen.findByRole("button", {
    name: OPEN_AGENTIC_PLANE,
  });
  fireEvent.click(openToastButton);

  expect(screen.getByLabelText("Agentic Plane")).toBeTruthy();
  expect(screen.queryByRole("button", { name: OPEN_AGENTIC_PLANE })).toBeNull();

  await act(async () => {
    aiStream.push({
      text: [
        "Calculating total for A1:B2",
        '{"kind":"set-cell","sheet":"Sheet1","cell":"C1","contents":"=SUM(A1:B2)"}',
      ].join("\n"),
      type: "finish",
    });
    aiStream.complete();
  });

  const plane = screen.getByLabelText("Agentic Plane");
  await within(plane).findByText("Calculated Preview");
  expect(within(plane).getByText("Sheet1!C1")).toBeTruthy();
  expect(within(plane).getByText("50")).toBeTruthy();

  const acceptButton = within(plane).getByRole("button", {
    name: "Accept into Draft",
  });
  fireEvent.click(acceptButton);

  await screen.findByRole("button", { name: "C1: 50" });
  expect(screen.queryByLabelText("Agentic Plane")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(host.saves).toHaveLength(1));
  expect(host.saves[0]?.text).toContain("=SUM(A1:B2)");
}, 15_000);

it("cancels active host runs on unmount and supports StrictMode stale Re-run", async () => {
  history.replaceState(null, "", "/?binding=binding");
  const host = new FakeHost(workbookFile({ A1: "10", B1: "20" }));
  const gateway = createFakeGateway();
  gateway.queueThemeStream();

  const session = new EditorSession(host, workbooks, "binding");
  sessions.push(session);

  const { unmount } = render(
    <StrictMode>
      <SheetsApp gateway={gateway.client} session={session} />
    </StrictMode>
  );
  await act(() => session.start());

  fireEvent.click(
    screen.getByRole("button", { name: "Switch to Whole workbook" })
  );

  const firstStream = gateway.queueAgentStream("exec-ui-1");
  gateway.queueAgentRun(() => ({
    execution: "exec-ui-1",
    retried: false,
    status: "queued",
  }));

  fireEvent.change(screen.getByLabelText("Agentic command"), {
    target: { value: "Compute sum in C1" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Run" }));

  await waitFor(() => expect(gateway.agentRuns).toHaveLength(1));
  const firstRequest = gateway.agentRuns[0]?.request;

  await act(async () => {
    firstStream.push({
      execution: "exec-ui-1",
      kind: "status",
      status: "complete",
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"C1","contents":"=A1+B1"}',
    });
    firstStream.complete();
  });

  await screen.findByText("Edit proposal ready");

  act(() => {
    session.apply({
      cell: "A1",
      contents: "100",
      kind: "enter",
      sheet: "Sheet1",
    });
  });

  const rerunButton = await screen.findByRole("button", { name: "Re-run" });

  const pendingGate = createDeferred<AgentRunResult>();
  gateway.queueAgentRun((_input, signal) => {
    signal?.addEventListener("abort", () => {
      pendingGate.reject(
        Object.assign(new Error("aborted"), { name: "AbortError" })
      );
    });
    return pendingGate.promise;
  });

  fireEvent.click(rerunButton);
  await waitFor(() => expect(gateway.agentRuns).toHaveLength(2));
  const [, secondRun] = gateway.agentRuns;
  expect(secondRun?.request).not.toBe(firstRequest);
  expect(secondRun?.prompt).toContain("A1: 100");

  unmount();
  await waitFor(() =>
    expect(gateway.agentCancels).toEqual([{ request: secondRun?.request }])
  );
});

it("blocks proposal acceptance at the UI boundary while a cell edit is pending and clears once discarded", async () => {
  history.replaceState(null, "", "/?binding=binding");
  const host = new FakeHost(workbookFile({ A1: "10", B1: "20" }));
  const gateway = createFakeGateway();
  gateway.queueThemeStream();

  const session = new EditorSession(host, workbooks, "binding");
  sessions.push(session);

  render(<SheetsApp gateway={gateway.client} session={session} />);
  await act(() => session.start());

  const aiStream = gateway.queueAiStream();
  fireEvent.change(screen.getByLabelText("Agentic command"), {
    target: { value: "Set A1 to 42" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  await act(async () => {
    aiStream.push({
      text: '{"kind":"set-cell","sheet":"Sheet1","cell":"A1","contents":"42"}',
      type: "finish",
    });
    aiStream.complete();
  });

  await screen.findByText("Edit proposal ready");

  const cellInput = screen.getByLabelText<HTMLInputElement>("A1");
  fireEvent.change(cellInput, { target: { value: "99" } });

  fireEvent.click(screen.getByRole("button", { name: "Accept into Draft" }));
  expect(screen.getByRole("status").textContent).toBe(
    "Finish or discard your pending cell or sheet edit first."
  );
  expect(
    session.getSnapshot().workbook?.contents({ cell: "A1", sheet: "Sheet1" })
  ).toBe("10");

  fireEvent.keyDown(cellInput, { key: "Escape" });
  expect(screen.getByRole("status").textContent).not.toBe(
    "Finish or discard your pending cell or sheet edit first."
  );

  fireEvent.click(screen.getByRole("button", { name: "Accept into Draft" }));
  await screen.findByRole("button", { name: "A1: 42" });
});
