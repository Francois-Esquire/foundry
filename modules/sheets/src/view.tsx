import { defaultGatewayClient } from "@foundry/agentic-kit/view";
import { createRoot } from "react-dom/client";
import { loadWorkbooks } from "./composition";
import { SheetsApp } from "./editor/app";
import { ArtifactWorkbookHost } from "./editor/artifact-host";
import { EditorSession } from "./editor/session";

const root = document.getElementById("root");
if (!root) {
  throw new Error("Sheets root is missing");
}
const session = new EditorSession(
  new ArtifactWorkbookHost(),
  await loadWorkbooks(),
  new URLSearchParams(location.search).get("binding")
);
createRoot(root).render(
  <SheetsApp gateway={defaultGatewayClient} session={session} />
);
session.start().catch(() => undefined);
