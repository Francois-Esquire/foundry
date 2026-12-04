import { z } from "zod";
import {
  isBlockedHostname,
  parseSecretRef,
  SECRET_PROXY_LIMITS,
  SECRET_PROXY_METHODS,
  type SecretProxy,
  type SecretProxyPolicy,
} from "~/main/ecosystem/secret-proxy";
import {
  constrained,
  defineUnary,
  described,
  fields,
  object,
  optional,
  portable,
  required,
  text,
  type WorksCapability,
} from "~/main/gateway/provider-kit";

export const SECRET_CAPABILITIES = Object.freeze({
  fetch: "works.secrets.fetch",
});

const secretConstraintsSchema = z.strictObject({
  hosts: z
    .array(z.string().trim().min(1).max(253))
    .min(1)
    .max(SECRET_PROXY_LIMITS.maxHosts),
  methods: z
    .array(z.enum(SECRET_PROXY_METHODS))
    .min(1)
    .max(SECRET_PROXY_METHODS.length)
    .optional(),
  secrets: z
    .array(z.string().trim().min(1).max(120))
    .min(1)
    .max(SECRET_PROXY_LIMITS.maxSecrets),
});

function parseSecretPolicy(raw: unknown): SecretProxyPolicy {
  const parsed = secretConstraintsSchema.parse(raw);
  const hosts = [
    ...new Set(parsed.hosts.map((host) => host.toLowerCase())),
  ].sort();
  for (const host of hosts) {
    if (host.includes("*") || host.includes("/") || isBlockedHostname(host)) {
      throw new Error(`Secret Proxy host "${host}" is not allowed`);
    }
  }
  const secrets = [...new Set(parsed.secrets)].sort();
  for (const secret of secrets) {
    if (!parseSecretRef(secret)) {
      throw new Error(`Unknown Vault secret reference "${secret}"`);
    }
  }
  const methods = parsed.methods
    ? [...new Set(parsed.methods)].sort()
    : (["GET", "POST"] as const);
  return { hosts, methods, secrets };
}

const injectionSchema = z.strictObject({
  header: z.string().trim().min(1).max(64),
  prefix: z.string().max(32).optional(),
  secret: z.string().trim().min(1).max(120),
});

export function secretCapabilities(
  proxy: SecretProxy
): readonly WorksCapability[] {
  const capability = SECRET_CAPABILITIES.fetch;
  return [
    defineUnary({
      capability,
      documentation:
        "Execute an HTTPS request through the host Vault Secret Proxy so credentials are injected in the host and never exposed to the Module.",
      input: fields({
        body: optional(
          z.string(),
          text("Optional UTF-8 request body (max 1 MiB).")
        ),
        headers: optional(
          z.record(z.string(), z.string()),
          described("Optional non-sensitive request headers.")
        ),
        inject: required(
          z
            .array(injectionSchema)
            .min(1)
            .max(SECRET_PROXY_LIMITS.maxInjections),
          portable({
            description:
              "Host-side Vault secret header injections allowed by this Module's grant.",
            items: object(
              {
                header: text(
                  "HTTP header name (e.g. authorization, x-api-key)."
                ),
                prefix: text("Optional header prefix such as 'Bearer '."),
                secret: text("Vault secret reference '<ownerId>:<key>'."),
              },
              ["header", "secret"]
            ),
            type: "array",
          })
        ),
        method: optional(
          z.enum(SECRET_PROXY_METHODS),
          portable({
            description: "HTTP method allowed by this Module's grant.",
            enum: [...SECRET_PROXY_METHODS],
            type: "string",
          })
        ),
        url: required(
          z.string().trim().min(1).max(2048),
          text("HTTPS destination URL whose host is in the grant allowlist.")
        ),
      }),
      invoke: (input, context, policy) =>
        proxy.fetch(context.principal, input, policy.value, context.signal),
      output: object(
        {
          body: text("Response body text (redacted and bounded to 2 MiB)."),
          headers: described("Scrubbed HTTP response headers."),
          status: portable({
            description: "HTTP status code.",
            type: "integer",
          }),
          truncated: portable({
            description: "True if response body exceeded the host byte cap.",
            type: "boolean",
          }),
        },
        ["body", "headers", "status", "truncated"]
      ),
      policy: constrained(capability, parseSecretPolicy),
    }),
  ];
}
