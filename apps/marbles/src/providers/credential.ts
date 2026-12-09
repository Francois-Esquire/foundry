import { ENV_NAME } from "~/lib/providers/store";

export function optionalCredential(
  env: Readonly<Record<string, string | undefined>>,
  reference: string
) {
  return ENV_NAME.test(reference)
    ? env[reference]?.trim() || undefined
    : undefined;
}

export function credential(
  env: Readonly<Record<string, string>>,
  reference: string
) {
  if (!ENV_NAME.test(reference)) {
    throw new Error(
      "Credential setting must name an environment variable, not hold a value."
    );
  }
  const value = optionalCredential(env, reference);
  if (!value) {
    throw new Error(`Missing configured environment variable ${reference}.`);
  }
  return value;
}
