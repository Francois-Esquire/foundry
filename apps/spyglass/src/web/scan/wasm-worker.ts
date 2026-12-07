import {
  createScanWorkerHandler,
  type ScanWorkerRequest,
  type ScanWorkerResponse,
} from "./scan-engine";

interface WorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<ScanWorkerRequest>) => void
  ): void;
  postMessage(message: ScanWorkerResponse): void;
}

const workerScope = globalThis as unknown as WorkerScope;

async function fetchWasmModule(): Promise<WebAssembly.Module> {
  const wasmUrl = new URL(
    "../../../dist/wasm/spyglass_wasm.wasm",
    import.meta.url
  );
  const response = await fetch(wasmUrl);
  if (!response.ok) {
    throw new Error(
      `Failed to load the Spyglass WASM engine (${response.status}).`
    );
  }
  return typeof WebAssembly.compileStreaming === "function"
    ? await WebAssembly.compileStreaming(response.clone()).catch(async () =>
        WebAssembly.compile(await response.arrayBuffer())
      )
    : await WebAssembly.compile(await response.arrayBuffer());
}

const handleMessage = createScanWorkerHandler({
  loadModule: fetchWasmModule,
  post: (message) => workerScope.postMessage(message),
});

workerScope.addEventListener("message", (event) => {
  handleMessage(event.data).catch(() => undefined);
});
