import { useKeyboard } from "@opentui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Action } from "~/components/ui/action";
import { blockMouse } from "~/components/ui/dialog";
import { Text } from "~/components/ui/text";
import { TextInput } from "~/components/ui/text-input";
import { theme } from "~/components/ui/theme";
import type {
  ClaudeSandboxLoginResult,
  ClaudeSandboxLoginState,
} from "~/model/claude-login";

export interface ClaudeLoginController {
  readonly cancel: () => Promise<void>;
  readonly done: Promise<ClaudeSandboxLoginResult>;
  readonly submitCode: (code: string) => void;
}

export type StartClaudeLogin = (options: {
  readonly onState: (state: ClaudeSandboxLoginState) => void;
  readonly providerId?: string;
}) => ClaudeLoginController;

function formatClaudeLoginSuccess(result: ClaudeSandboxLoginResult): string {
  const details = [result.email, result.subscriptionType].filter(
    (part): part is string => Boolean(part)
  );
  return details.length > 0
    ? `Claude Code signed in for sandboxes (${details.join(" · ")}).`
    : "Claude Code signed in for sandboxes.";
}

export function ClaudeSandboxLoginDialog({
  onCancel,
  onComplete,
  providerId,
  startLogin,
}: {
  readonly onCancel: () => void;
  readonly onComplete: (message: string) => void;
  readonly providerId?: string;
  readonly startLogin: StartClaudeLogin;
}) {
  const [state, setState] = useState<ClaudeSandboxLoginState>({
    message: "Starting sandbox for Claude Code sign-in...",
    phase: "preparing",
  });
  const [code, setCode] = useState("");
  const submittedRef = useRef(false);
  const controllerRef = useRef<ClaudeLoginController | undefined>(undefined);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    let active = true;
    let completed = false;
    const controller = startLogin({
      onState: (next) => {
        if (active) {
          setState(next);
        }
      },
      ...(providerId === undefined ? {} : { providerId }),
    });
    controllerRef.current = controller;
    controller.done.then(
      (result) => {
        if (!active) {
          return;
        }
        completed = true;
        onCompleteRef.current(formatClaudeLoginSuccess(result));
      },
      (error: unknown) => {
        if (!active) {
          return;
        }
        setState({
          message: error instanceof Error ? error.message : String(error),
          phase: "failed",
        });
      }
    );
    return () => {
      active = false;
      if (!completed) {
        controller.cancel().catch(() => undefined);
      }
    };
  }, [providerId, startLogin]);

  const handleCancel = useCallback(() => {
    controllerRef.current?.cancel().catch(() => undefined);
    onCancel();
  }, [onCancel]);

  const handleSubmit = useCallback(() => {
    const trimmed = code.trim();
    if (!trimmed || state.phase !== "awaiting-code" || submittedRef.current) {
      return;
    }
    submittedRef.current = true;
    controllerRef.current?.submitCode(trimmed);
  }, [code, state.phase]);

  useKeyboard((key) => {
    if (key.name === "escape" || (key.ctrl && key.name === "c")) {
      key.preventDefault();
      handleCancel();
      return;
    }
    if (
      (key.name === "return" || key.name === "enter") &&
      state.phase === "failed"
    ) {
      key.preventDefault();
      handleCancel();
    }
  });

  const title =
    providerId && providerId !== "claude-code"
      ? `Sign in Claude Code (${providerId}) for sandboxes`
      : "Sign in Claude Code for sandboxes";

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Full-screen modal backdrop absorbs mouse clicks behind the dialog.
    <box
      alignItems="center"
      height="100%"
      id="dialog:claude-sandbox-login"
      justifyContent="center"
      left={0}
      onMouseDown={blockMouse}
      position="absolute"
      top={0}
      width="100%"
      zIndex={120}
    >
      <box
        backgroundColor={theme.colors.background}
        border
        borderColor={
          state.phase === "failed" ? theme.colors.error : theme.colors.primary
        }
        borderStyle="rounded"
        flexDirection="column"
        gap={1}
        maxWidth={78}
        padding={1}
        width="90%"
      >
        <text fg={theme.colors.primary}>
          <strong>{title}</strong>
        </text>

        {(state.phase === "preparing" || state.phase === "verifying") && (
          <Text wrapMode="word">{state.message}</Text>
        )}

        {state.phase === "awaiting-code" && (
          <box flexDirection="column" gap={1}>
            <Text wrapMode="word">
              {state.browserOpened
                ? "Opened Claude sign-in in your browser. Approve access, then paste the code below:"
                : "Open this link in your browser, approve access, then paste the code below:"}
            </Text>
            <text fg={theme.colors.accent} wrapMode="word">
              {state.url}
            </text>
            <box flexDirection="column">
              <text fg={theme.colors.mutedForeground}>
                Authentication code:
              </text>
              <TextInput
                focused
                id="claude-login:code"
                onInput={setCode}
                onSubmit={handleSubmit}
                value={code}
              />
            </box>
          </box>
        )}

        {state.phase === "failed" && (
          <text fg={theme.colors.error} wrapMode="word">
            {state.message}
          </text>
        )}

        <box flexDirection="row" flexWrap="wrap" gap={2}>
          {state.phase === "awaiting-code" && (
            <Action
              active={code.trim().length > 0}
              id="claude-login:submit"
              label="Enter · Submit code"
              onAction={handleSubmit}
              value="submit"
            />
          )}
          <Action
            id="claude-login:cancel"
            label={state.phase === "failed" ? "Esc · Close" : "Esc · Cancel"}
            onAction={handleCancel}
            value="cancel"
          />
        </box>
      </box>
    </box>
  );
}
