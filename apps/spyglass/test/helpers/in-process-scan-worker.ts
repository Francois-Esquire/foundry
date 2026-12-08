import { loadWasmModule } from "../../src/host/engine";
import type { ScanWorker } from "../../src/web/scan/scan-client";
import {
  createScanWorkerHandler,
  type ScanWorkerRequest,
  type ScanWorkerResponse,
} from "../../src/web/scan/scan-engine";

export function createInProcessScanWorker(): ScanWorker {
  const messageListeners: ((
    event: MessageEvent<ScanWorkerResponse>
  ) => void)[] = [];
  let terminated = false;

  const handleMessage = createScanWorkerHandler({
    loadModule: () => Promise.resolve(loadWasmModule()),
    post: (message) => {
      if (terminated) {
        return;
      }
      for (const listener of messageListeners) {
        listener({ data: message } as MessageEvent<ScanWorkerResponse>);
      }
    },
  });

  return {
    addEventListener(type, listener) {
      if (type === "message") {
        messageListeners.push(
          listener as (event: MessageEvent<ScanWorkerResponse>) => void
        );
      }
    },
    postMessage(request: ScanWorkerRequest) {
      if (terminated) {
        return;
      }
      handleMessage(request).catch(() => undefined);
    },
    terminate() {
      terminated = true;
    },
  };
}
