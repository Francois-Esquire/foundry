import { FakeCliProcess } from "./fake-app-server";

export class FakePi extends FakeCliProcess {
  protected override onLine(message: Record<string, unknown>): void {
    super.onLine(message);
    if (message.type !== "extension_ui_response") {
      this.send({
        command: message.type,
        data:
          message.type === "get_state"
            ? { sessionId: "native-1" }
            : { disposition: "started" },
        id: message.id,
        success: true,
        type: "response",
      });
    }
  }
}
