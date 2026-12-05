import { defaultGatewayClient } from "@foundry/agentic-kit/view";
import { createRoot } from "react-dom/client";
import { DocumentsApp } from "./editor/app";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Missing #root mount element");
}

function updateUrlBinding(binding: string): void {
  history.replaceState(null, "", `?binding=${encodeURIComponent(binding)}`);
}

const initialBinding = new URLSearchParams(location.search).get("binding");

createRoot(rootElement).render(
  <DocumentsApp
    gateway={defaultGatewayClient}
    initialBinding={initialBinding}
    onBindingChanged={updateUrlBinding}
  />
);
