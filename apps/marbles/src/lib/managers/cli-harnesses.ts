import { PI_DEFAULT_MODEL } from "@foundry/models/drivers/pi";
import type { Container } from "@foundry/sandbox";

export const CLI_HARNESS_IDS = ["claude-code", "codex", "pi"] as const;
export type CliHarness = (typeof CLI_HARNESS_IDS)[number];

export type SandboxArchitecture = "aarch64" | "x86_64";

const NPM_ARCHITECTURE: Record<SandboxArchitecture, "arm64" | "x64"> = {
  aarch64: "arm64",
  x86_64: "x64",
};

export interface SandboxFile {
  readonly executable: boolean;
  readonly member: string;
  readonly path: string;
}

export type SandboxArchive =
  | { readonly sha256: string; readonly url: string }
  | { readonly sha512: string; readonly url: string };

export interface SandboxArtifact {
  readonly archive?: SandboxArchive;
  readonly executable: string;
  readonly files: readonly SandboxFile[];
  readonly packageName: string;
  readonly version: string;
}

interface ApiKeyAuth {
  readonly apiKey: string;
  readonly kind: "apiKey";
}

interface ClaudeApiKeyAuth extends ApiKeyAuth {
  readonly baseURL?: string;
  readonly customHeaders?: string;
  readonly modelEnv?: Readonly<Record<string, string>>;
}

interface ClaudeBearerAuth {
  readonly baseURL?: string;
  readonly customHeaders?: string;
  readonly kind: "bearer";
  readonly modelEnv?: Readonly<Record<string, string>>;
  readonly token: string;
}

interface ClaudeCloudAuth {
  readonly env: Readonly<Record<string, string>>;
  readonly kind: "cloud";
  readonly provider: "bedrock" | "foundry";
}

interface ClaudeOauthAuth {
  readonly kind: "oauth";
  readonly token: string;
}

interface ClaudeSandboxLoginAuth {
  readonly configDir: string;
  readonly kind: "sandbox-login";
}

interface ChatgptAuth {
  readonly kind: "chatgpt";
  readonly tokens: {
    readonly accessToken: string;
    readonly chatgptAccountId: string;
  };
}

interface SandboxAuthentication {
  readonly "claude-code":
    | ClaudeApiKeyAuth
    | ClaudeBearerAuth
    | ClaudeCloudAuth
    | ClaudeOauthAuth
    | ClaudeSandboxLoginAuth;
  readonly codex: ApiKeyAuth | ChatgptAuth;
  readonly pi: ApiKeyAuth;
}

export type SandboxAuth<H extends CliHarness = CliHarness> =
  SandboxAuthentication[H];

export interface SandboxAuthOptions {
  readonly apiKey?: string;
  readonly bin?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly ignoreHostSettings?: boolean;
  readonly modelId?: string;
  readonly oauthToken?: string;
  readonly providerInstanceId?: string;
  readonly sandboxAuthDir?: string;
}

export type SandboxAuthenticator<H extends CliHarness = CliHarness> = (
  options: SandboxAuthOptions
) => Promise<SandboxAuth<H>>;

export type SandboxProvisioningMode = "auto" | "prebaked" | "upload";

export interface SandboxPrepareContext<Auth = unknown> {
  readonly auth: Auth;
  readonly container: Container;
  readonly executable: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly state: string;
}

interface SandboxDescriptorBase<Auth = unknown> {
  authenticate?(options: SandboxAuthOptions): Promise<Auth>;
  env(state: string, auth: Auth): Readonly<Record<string, string>>;
  readonly ignoresOauthToken?: true;
  readonly pathEntries?: readonly string[];
  prepare?(context: SandboxPrepareContext<Auth>): Promise<void>;
  readonly releaseBaseURL?: string;
  readonly reservedEnvironment: readonly string[];
  readonly stateDir: string;
  readonly usesHostCodingTools?: true;
}

interface ArtifactSandboxDescriptor<Auth = unknown>
  extends SandboxDescriptorBase<Auth> {
  artifact(architecture: SandboxArchitecture): SandboxArtifact;
  readonly executable?: string;
  readonly expectedVersion: string;
  readonly prebakedExecutable?: string;
  readonly provisioning?: "auto" | "upload";
}

type PrebakedExecutableSource =
  | {
      artifact?(architecture: SandboxArchitecture): SandboxArtifact;
      readonly executable?: string;
      readonly prebakedExecutable: string;
    }
  | {
      artifact?(architecture: SandboxArchitecture): SandboxArtifact;
      readonly executable: string;
      readonly prebakedExecutable?: string;
    }
  | {
      artifact(architecture: SandboxArchitecture): SandboxArtifact;
      readonly executable?: string;
      readonly prebakedExecutable?: string;
    };

type PrebakedSandboxDescriptor<Auth = unknown> = SandboxDescriptorBase<Auth> &
  PrebakedExecutableSource & {
    readonly expectedVersion?: string;
    readonly provisioning: "prebaked";
  };

export type SandboxDescriptor<Auth = unknown> =
  | ArtifactSandboxDescriptor<Auth>
  | PrebakedSandboxDescriptor<Auth>;

export interface CliHarnessDescriptor<H extends CliHarness>
  extends ArtifactSandboxDescriptor<SandboxAuth<H>> {
  readonly executor: TurnExecutorRef & { readonly harness: H };
}

const CLAUDE_SDK_VERSION = "0.3.330";
const CLAUDE_CLI_VERSION = "2.1.330";
const CODEX_VERSION = "0.166.0";
const PI_VERSION = "1.3.0";
const PI_RELEASE = `https://github.com/earendil-works/pi/releases/download/v${PI_VERSION}/`;
const PI_CHECKSUMS: Record<SandboxArchitecture, string> = {
  aarch64: "7fd2ea14fca390ebf9f47438baaef07c4b3d13db7cc8e459831118391b7ea65b",
  x86_64: "24f5be328b66d4da36876296989501974f43ab8434fbb57c35c523a3ea505ded",
};

const CLAUDE_STATE_DIR = "claude";
const CODEX_STATE_DIR = "codex";

const CODEX_MEMBERS = [
  "bin/codex",
  "bin/codex-code-mode-host",
  "codex-resources/bwrap",
  "codex-path/rg",
  "codex-package.json",
];

export const TRANSPORT_TRUST_ENVIRONMENT = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

export const PROCESS_INJECTION_ENVIRONMENT = [
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "LD_ORIGIN_PATH",
  "GCONV_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_FALLBACK_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_OPTIONS",
  "BASH_ENV",
  "ENV",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONINSPECT",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
] as const;

export const SANDBOX_SECURITY_ENVIRONMENT = [
  ...TRANSPORT_TRUST_ENVIRONMENT,
  ...PROCESS_INJECTION_ENVIRONMENT,
] as const;

export const TRUSTED_PREPARE_ENVIRONMENT: Readonly<Record<string, string>> = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
};

export const CLI_HARNESSES: {
  readonly [H in CliHarness]: CliHarnessDescriptor<H>;
} = {
  "claude-code": {
    artifact: (architecture) => ({
      executable: "/opt/foundry/bin/claude",
      files: [
        {
          executable: true,
          member: "package/claude",
          path: "/opt/foundry/bin/claude",
        },
      ],
      packageName: `@anthropic-ai/claude-agent-sdk-linux-${NPM_ARCHITECTURE[architecture]}`,
      version: CLAUDE_SDK_VERSION,
    }),
    env: (state, auth): Record<string, string> => {
      if (auth.kind === "sandbox-login") {
        return {
          CLAUDE_CONFIG_DIR: auth.configDir,
        };
      }
      const configDir = `${state}/${CLAUDE_STATE_DIR}`;
      if (auth.kind === "oauth") {
        return {
          CLAUDE_CODE_OAUTH_TOKEN: auth.token,
          CLAUDE_CONFIG_DIR: configDir,
        };
      }
      if (auth.kind === "bearer") {
        return {
          ...(auth.modelEnv ?? {}),
          ANTHROPIC_AUTH_TOKEN: auth.token,
          ...(auth.baseURL ? { ANTHROPIC_BASE_URL: auth.baseURL } : {}),
          ...(auth.customHeaders
            ? { ANTHROPIC_CUSTOM_HEADERS: auth.customHeaders }
            : {}),
          CLAUDE_CONFIG_DIR: configDir,
        };
      }
      if (auth.kind === "cloud") {
        return {
          ...auth.env,
          CLAUDE_CONFIG_DIR: configDir,
        };
      }
      return {
        ...(auth.modelEnv ?? {}),
        ANTHROPIC_API_KEY: auth.apiKey,
        ...(auth.baseURL ? { ANTHROPIC_BASE_URL: auth.baseURL } : {}),
        ...(auth.customHeaders
          ? { ANTHROPIC_CUSTOM_HEADERS: auth.customHeaders }
          : {}),
        CLAUDE_CONFIG_DIR: configDir,
      };
    },
    executor: {
      harness: "claude-code",
      model: "opus",
      provider: "claude-code",
    },
    expectedVersion: CLAUDE_CLI_VERSION,
    reservedEnvironment: [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_BASE_URL",
      "ANTHROPIC_FOUNDRY_RESOURCE",
      "ANTHROPIC_VERTEX_BASE_URL",
      "AWS_ACCESS_KEY_ID",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_DEFAULT_REGION",
      "AWS_REGION",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
      "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
      "CLAUDE_CODE_SKIP_VERTEX_AUTH",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CONFIG_DIR",
      "GOOGLE_APPLICATION_CREDENTIALS",
      ...SANDBOX_SECURITY_ENVIRONMENT,
    ],
    stateDir: CLAUDE_STATE_DIR,
  },
  codex: {
    artifact: (architecture) => ({
      executable: "/opt/foundry/bin/codex",
      files: CODEX_MEMBERS.map((member) => ({
        executable: member !== "codex-package.json",
        member: `package/vendor/${architecture}-unknown-linux-musl/${member}`,
        path: `/opt/foundry/${member}`,
      })),
      packageName: "@openai/codex",
      version: `${CODEX_VERSION}-linux-${NPM_ARCHITECTURE[architecture]}`,
    }),
    env: (state, auth) => ({
      CODEX_HOME: `${state}/${CODEX_STATE_DIR}`,
      ...(auth.kind === "apiKey" ? { OPENAI_API_KEY: auth.apiKey } : {}),
    }),
    executor: { harness: "codex", model: "gpt-5.5", provider: "codex" },
    expectedVersion: CODEX_VERSION,
    ignoresOauthToken: true,
    pathEntries: ["/opt/foundry/codex-path"],
    reservedEnvironment: [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "OPENAI_BASE_URL",
      "AZURE_OPENAI_ENDPOINT",
      "AZURE_OPENAI_API_KEY",
      ...SANDBOX_SECURITY_ENVIRONMENT,
    ],
    stateDir: CODEX_STATE_DIR,
  },
  pi: {
    artifact: (architecture) => ({
      archive: {
        sha256: PI_CHECKSUMS[architecture],
        url: `${PI_RELEASE}pi-linux-${NPM_ARCHITECTURE[architecture]}.tar.gz`,
      },
      executable: "/opt/foundry/pi/pi",
      files: [
        { executable: true, member: "pi/pi", path: "/opt/foundry/pi/pi" },
        {
          executable: false,
          member: "pi/photon_rs_bg.wasm",
          path: "/opt/foundry/pi/photon_rs_bg.wasm",
        },
        {
          executable: false,
          member: "pi/package.json",
          path: "/opt/foundry/pi/package.json",
        },
      ],
      packageName: "@earendil-works/pi-coding-agent",
      version: PI_VERSION,
    }),
    env: (state, auth) => ({
      FOUNDRY_PI_API_KEY: auth.apiKey,
      PI_CODING_AGENT_DIR: `${state}/pi`,
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    }),
    executor: {
      harness: "pi",
      model: PI_DEFAULT_MODEL,
      provider: "pi",
    },
    expectedVersion: PI_VERSION,
    ignoresOauthToken: true,
    releaseBaseURL: PI_RELEASE,
    reservedEnvironment: [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "OPENAI_BASE_URL",
      "AZURE_OPENAI_ENDPOINT",
      "AZURE_OPENAI_API_KEY",
      "GOOGLE_GEMINI_BASE_URL",
      "FOUNDRY_PI_API_KEY",
      ...SANDBOX_SECURITY_ENVIRONMENT,
    ],
    stateDir: "pi",
    usesHostCodingTools: true,
  },
};

export function isCliHarness(id: string | undefined): id is CliHarness {
  return CLI_HARNESS_IDS.some((harness) => harness === id);
}

export interface TurnExecutorRef {
  readonly harness: string;
  readonly model: string;
  readonly provider: string;
}

const DIRECT_HARNESS = "direct";

export function harnessOf(
  provider: string,
  execution?: { readonly harness: string } | null
): string {
  if (execution === undefined && isCliHarness(provider)) {
    return provider;
  }
  return execution?.harness ?? DIRECT_HARNESS;
}

export function isSandboxArchitecture(
  name: string
): name is SandboxArchitecture {
  return Object.hasOwn(NPM_ARCHITECTURE, name);
}

export function reservedEnvironmentFor(
  harness: string,
  descriptor?: Pick<SandboxDescriptor<unknown>, "reservedEnvironment">
): readonly string[] {
  const builtin = isCliHarness(harness)
    ? CLI_HARNESSES[harness].reservedEnvironment
    : undefined;
  if (builtin === undefined) {
    if (descriptor === undefined) {
      return harness === DIRECT_HARNESS ? [] : SANDBOX_SECURITY_ENVIRONMENT;
    }
    return [
      ...new Set([
        ...SANDBOX_SECURITY_ENVIRONMENT,
        ...descriptor.reservedEnvironment,
      ]),
    ];
  }
  if (descriptor === undefined) {
    return builtin;
  }
  return [...new Set([...builtin, ...descriptor.reservedEnvironment])];
}

export function assertSafeContainerEnvironment(
  harness: string,
  containerEnv: Readonly<Record<string, string>>,
  descriptor?: Pick<SandboxDescriptor<unknown>, "reservedEnvironment">
): void {
  const reservedEnvironment = reservedEnvironmentFor(harness, descriptor);
  if (reservedEnvironment.length === 0) {
    return;
  }
  const conflicts = reservedEnvironment.filter(
    (key) => Object.hasOwn(containerEnv, key) && containerEnv[key] !== undefined
  );
  if (conflicts.length > 0) {
    throw new Error(
      `Cannot start ${harness} session: container environment defines reserved variable(s): ${conflicts.join(", ")}.`
    );
  }
}
