import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { createCodexAppServer } from "ai-sdk-provider-codex-cli";
import { environmentOverlay } from "../environment-overlay";
import { privateConfig } from "./config";

export function appServer(
  create: typeof createCodexAppServer,
  binPath: string | undefined,
  env: Readonly<Record<string, string>>,
  apiKey: string | undefined,
  isolated = false
) {
  const home = apiKey
    ? mkdtempSync(join(tmpdir(), "codex-account-"))
    : undefined;
  const cleanup = () => {
    if (home) {
      rmSync(home, { force: true, recursive: true });
    }
  };
  try {
    const childEnv = environmentOverlay(env, "");
    if (home) {
      const config = privateConfig(isolated ? undefined : env);
      writeFileSync(join(home, "config.toml"), config.toml, { mode: 0o600 });
      Object.assign(childEnv, config.env, {
        CODEX_API_KEY: "",
        CODEX_HOME: home,
        OPENAI_API_KEY: "",
      });
    }
    const client = create({
      defaultSettings: {
        ...(binPath ? { codexPath: binPath } : {}),
        env: childEnv,
        logger: false,
      },
    });
    return {
      client,
      close: async () => {
        try {
          await client.close();
        } finally {
          cleanup();
        }
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function authorize(
  model: LanguageModelV4,
  apiKey?: string,
  subscription?: boolean
) {
  if (!(apiKey || subscription)) {
    return;
  }
  const rpc = (
    model as {
      client?: {
        request(
          method: string,
          params: object
        ): Promise<{ account?: { type?: string }; type?: string }>;
      };
    }
  ).client;
  if (!rpc?.request) {
    throw new Error(
      "The Codex app-server connection cannot verify the selected account."
    );
  }
  if (apiKey) {
    const login = await rpc.request("account/login/start", {
      apiKey,
      type: "apiKey",
    });
    if (login.type !== "apiKey") {
      throw new Error("Codex did not accept the selected API account.");
    }
  } else {
    const { account } = await rpc.request("account/read", {
      refreshToken: false,
    });
    if (account?.type !== "chatgpt") {
      throw new Error(
        "The selected Codex home requires a signed-in ChatGPT subscription."
      );
    }
  }
}
