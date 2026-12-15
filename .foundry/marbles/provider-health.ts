import {
  artifact,
  feed,
  models,
  schedule,
  step,
  usage,
  workflow,
} from "@foundry.sh/marbles";

const LOW_HEADROOM_THRESHOLD = 0.2;

interface AccountHealth {
  readonly account: string;
  readonly budget?: unknown;
  readonly error?: string;
  readonly lowHeadroom: boolean;
  readonly provider?: string;
  readonly share?: number;
  readonly snapshot?: unknown;
  readonly status: "ok" | "error";
}

export const probeProviderAvailability = step("probe-provider-availability")
  .describe(
    "Check which local and remote model providers are currently available."
  )
  .do(async () => {
    const probes: readonly [string, string | { readonly provider: string }][] =
      [
        ["claude-code/sonnet", "claude-code/sonnet"],
        ["claude-code/opus", "claude-code/opus"],
        ["codex", { provider: "codex" }],
        ["antigravity", { provider: "antigravity" }],
        ["hermes", { provider: "hermes" }],
        ["pi", { provider: "pi" }],
        ["cursor", { provider: "cursor" }],
        ["vercel", { provider: "vercel" }],
      ];
    return Object.fromEntries(
      probes.map(([label, selection]) => [label, models.available(selection)])
    );
  });

export const queryProviderHeadroom = step("query-provider-headroom")
  .describe(
    "Query usage, headroom, and budget stats across configured provider accounts."
  )
  .do(async () => {
    const accounts = usage.list();
    const results: AccountHealth[] = await Promise.all(
      accounts.map(async (account): Promise<AccountHealth> => {
        const { name } = account;
        const provider = account.provider?.id;
        try {
          const [snapshot, share, budget] = await Promise.all([
            usage.query(name),
            usage.share(name),
            usage.budget(name),
          ]);
          return {
            account: name,
            budget,
            lowHeadroom: share !== undefined && share < LOW_HEADROOM_THRESHOLD,
            ...(provider === undefined ? {} : { provider }),
            ...(share === undefined ? {} : { share }),
            snapshot,
            status: "ok",
          };
        } catch (error) {
          return {
            account: name,
            error: error instanceof Error ? error.message : String(error),
            lowHeadroom: false,
            ...(provider === undefined ? {} : { provider }),
            status: "error",
          };
        }
      })
    );
    return results;
  });

export const providerHealth = workflow("provider-health")
  .describe(
    "Cross-harness provider health check combining model availability probes and account headroom/budget queries."
  )
  .config({ pool: "checks" })
  .parallel({
    accounts: queryProviderHeadroom,
    availability: probeProviderAvailability,
  })
  .do(async ({ accounts, availability }) => {
    const collectedAt = new Date().toISOString();
    const summaryLines =
      accounts.length === 0
        ? [
            "No usage accounts configured. Run `marbles providers setup --yes` to enable detected providers.",
          ]
        : accounts.map((entry) => {
            if (entry.status === "error") {
              return `- ${entry.account}: error (${entry.error})`;
            }
            const pct =
              entry.share === undefined
                ? "n/a"
                : `${Math.round(entry.share * 100)}% headroom`;
            const flag = entry.lowHeadroom ? " [LOW]" : "";
            return `- ${entry.account}: ${pct}${flag}`;
          });

    const artifactPayload = JSON.parse(
      JSON.stringify({ accounts, availability, collectedAt })
    ) as Record<string, unknown>;

    const version = await artifact.write(
      "provider-health.json",
      JSON.stringify(artifactPayload, null, 2)
    );
    const lowCount = accounts.filter((entry) => entry.lowHeadroom).length;
    await feed.post({
      artifact: version,
      caption: summaryLines.join("\n"),
      title:
        lowCount > 0
          ? `Provider health: ${lowCount} low-headroom account(s)`
          : `Provider health (${accounts.length} account${accounts.length === 1 ? "" : "s"})`,
    });

    return {
      accounts: accounts.map((entry) => ({
        account: entry.account,
        ...(entry.error === undefined ? {} : { error: entry.error }),
        lowHeadroom: entry.lowHeadroom,
        ...(entry.provider === undefined ? {} : { provider: entry.provider }),
        ...(entry.share === undefined ? {} : { share: entry.share }),
        status: entry.status,
      })),
      artifactVersion: version.id,
      availability,
      collectedAt,
    };
  });

export const providerHealthSchedule = schedule(providerHealth).every("6h");
