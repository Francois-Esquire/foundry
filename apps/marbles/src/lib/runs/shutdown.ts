export class EngineShutdownError extends Error {
  override readonly name: string = "EngineShutdownError";
}

export class EngineStoppingError extends EngineShutdownError {
  override readonly name = "EngineStoppingError";

  constructor() {
    super("engine is stopping");
  }
}

export class EngineRetiringError extends EngineShutdownError {
  override readonly name = "EngineRetiringError";

  constructor(name: string) {
    super(
      `${name} was not launched: this engine is retiring; launch it on the next engine generation`
    );
  }
}
