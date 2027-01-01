export type ClaudeSandboxLoginMode = "console" | "default" | "sso";

export type ClaudeSandboxLoginState =
  | { readonly message: string; readonly phase: "preparing" }
  | {
      readonly browserOpened: boolean;
      readonly phase: "awaiting-code";
      readonly url: string;
    }
  | { readonly message: string; readonly phase: "verifying" }
  | {
      readonly accountKey: string;
      readonly dir: string;
      readonly email?: string;
      readonly phase: "authenticated";
      readonly subscriptionType?: string;
    }
  | { readonly message: string; readonly phase: "failed" };

export interface ClaudeSandboxLoginResult {
  readonly accountKey: string;
  readonly dir: string;
  readonly email?: string;
  readonly subscriptionType?: string;
}
