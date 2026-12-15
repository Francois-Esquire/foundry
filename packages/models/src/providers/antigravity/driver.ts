import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessTurnDriver } from "@foundry/core/agents";
import {
  antigravityAcpArgv,
  buildAntigravityEnvironment,
  createAntigravityDriver as createPortableAntigravityDriver,
  type PortableAntigravityDriverOptions,
} from "../../drivers/antigravity";
import { createNodeAcpMcpBridge } from "../acp/mcp-bridge";
import { nonEmpty } from "../harness/payload";

export interface AntigravityDriverOptions
  extends PortableAntigravityDriverOptions {
  readonly stdioBridgeCommand?: string;
}

export function resolveAntigravityGeminiHome(
  geminiHome: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined
): string {
  const configured = nonEmpty(geminiHome) ?? nonEmpty(env?.GEMINI_HOME);
  if (configured !== undefined) {
    return configured;
  }
  const home = nonEmpty(env?.HOME) ?? homedir();
  return join(home, ".gemini");
}

export function createAntigravityDriver(
  options: AntigravityDriverOptions
): HarnessTurnDriver {
  const {
    authMethodId = "oauth-personal",
    geminiHome,
    includeDefaultCustomizations,
    stdioBridgeCommand,
    ...portableOptions
  } = options;
  const resolvedGeminiHome = resolveAntigravityGeminiHome(
    geminiHome,
    portableOptions.env
  );
  return createPortableAntigravityDriver({
    ...portableOptions,
    argv:
      portableOptions.argv ??
      antigravityAcpArgv(resolvedGeminiHome, {
        ...(includeDefaultCustomizations === undefined
          ? {}
          : { includeDefaultCustomizations }),
      }),
    authMethodId,
    ...(includeDefaultCustomizations === undefined
      ? {}
      : { includeDefaultCustomizations }),
    createMcpBridge:
      portableOptions.createMcpBridge ??
      createNodeAcpMcpBridge(
        stdioBridgeCommand === undefined ? {} : { stdioBridgeCommand }
      ),
    env: buildAntigravityEnvironment(portableOptions.env ?? {}, {
      authMethodId,
      geminiHome: resolvedGeminiHome,
    }),
    geminiHome: resolvedGeminiHome,
    mcpTransport: portableOptions.mcpTransport ?? "http",
  });
}
