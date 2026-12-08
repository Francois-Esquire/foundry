export function optionalCredential(
  env: Readonly<Record<string, string | undefined>>,
  reference: string
) {
  return env[reference]?.trim() || undefined;
}

export function credential(
  env: Readonly<Record<string, string>>,
  reference: string
) {
  const value = optionalCredential(env, reference);
  if (!value) {
    throw new Error(`Missing configured environment variable ${reference}.`);
  }
  return value;
}
