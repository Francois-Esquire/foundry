// @vitest-environment happy-dom
import { createFakeGateway } from "@foundry/agentic-kit/testing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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

  // 1. Theme stream sets dark appearance on document root.
  await act(async () => {
    themeStream.push({ effective: "dark", mode: "dark", revision: 1 });
  });
  await waitFor(() =>
    expect(document.documentElement.dataset.theme).toBe("dark")
  );

  // 2. Host sends foundry.approvals/waiting over editor-state port -> amber pill renders.
  const { hostPort } = connectHostPort("binding");
  await act(async () => {
    hostPort.postMessage({
      capabilities: ["works.ai.stream"],
      type: "foundry.approvals/waiting",
      version: 1,
    });
  });
  await screen.findByText("Waiting for your approval in Works…");

  // Clear waiting notice.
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

  // 3. Range selection: click A1 then Shift+click B2 -> scope chip updates to Sheet1!A1:B2.
  const cellA1 = screen.getByRole("button", { name: "A1: 10" });
  const cellB2 = screen.getByRole("button", { name: "B2: 15" });
  fireEvent.click(cellA1);
  fireEvent.click(cellB2, { shiftKey: true });
  expect(screen.getByText("Sheet1!A1:B2")).toBeTruthy();
  expect(cellB2.closest("td")?.dataset.inRange).toBe("true");

  // 4. Submit command via CommandBar -> RunToast appears -> clicking opens Agentic Plane & hides toast.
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

  // Agentic Plane is open and RunToast is hidden.
  expect(screen.getByLabelText("Agentic Plane")).toBeTruthy();
  expect(screen.queryByRole("button", { name: OPEN_AGENTIC_PLANE })).toBeNull();

  // Finish stream with a formula that evaluates to 50 via HyperFormula.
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

  // Calculated HyperFormula preview renders in Agentic Plane.
  const plane = screen.getByLabelText("Agentic Plane");
  await within(plane).findByText("Calculated Preview");
  expect(within(plane).getByText("Sheet1!C1")).toBeTruthy();
  expect(within(plane).getByText("50")).toBeTruthy();

  // 5. Accept into Draft -> cell updates in grid, then Save commits via host.
  const acceptButton = within(plane).getByRole("button", {
    name: "Accept into Draft",
  });
  fireEvent.click(acceptButton);

  await screen.findByRole("button", { name: "C1: 50" });
  expect(screen.queryByLabelText("Agentic Plane")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(host.saves).toHaveLength(1));
  expect(host.saves[0]?.text).toContain("=SUM(A1:B2)");
});
